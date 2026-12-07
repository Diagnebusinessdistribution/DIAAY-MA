
const express = require("express");
const path = require("path");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const { Blob } = require("buffer");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// =====================================
// 1. POSTGRESQL
// =====================================

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : false
});

// =====================================
// 2. CLOUDINARY
// =====================================

const CLOUDINARY_PRESET = "diaay_ma_images";

const imageStorageConfigured = Boolean(
  process.env.CLOUDINARY_CLOUD_NAME
);

// =====================================
// 3. PHOTOS : 3 MAXIMUM, 5 MO CHACUNE
// =====================================

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 3
  },
  fileFilter: (req, file, callback) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "image/webp"
    ];

    if (!allowed.includes(file.mimetype)) {
      return callback(
        new Error("Format accepté : JPG, PNG ou WebP.")
      );
    }

    callback(null, true);
  }
});

// =====================================
// 4. INITIALISATION DE LA BASE
// =====================================

async function initialiserBaseDeDonnees() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS utilisateurs (
      id SERIAL PRIMARY KEY,
      nom VARCHAR(100) NOT NULL,
      telephone VARCHAR(30) UNIQUE NOT NULL,
      mot_de_passe TEXT NOT NULL,
      role VARCHAR(20) NOT NULL
        CHECK (role IN ('acheteur', 'vendeur')),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS produits (
      id SERIAL PRIMARY KEY,
      nom VARCHAR(120) NOT NULL,
      description TEXT,
      prix NUMERIC NOT NULL,
      categorie VARCHAR(100),
      telephone_vendeur VARCHAR(30),
      image_url TEXT,
      utilisateur_id INTEGER REFERENCES utilisateurs(id)
        ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS utilisateur_id
    INTEGER REFERENCES utilisateurs(id) ON DELETE SET NULL
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS image_urls TEXT[] DEFAULT '{}'
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS signalements (
      id SERIAL PRIMARY KEY,
      produit_id INTEGER NOT NULL
        REFERENCES produits(id) ON DELETE CASCADE,
      utilisateur_id INTEGER NOT NULL
        REFERENCES utilisateurs(id) ON DELETE CASCADE,
      motif VARCHAR(60) NOT NULL,
      details TEXT DEFAULT '',
      statut VARCHAR(20) NOT NULL DEFAULT 'en_attente'
        CHECK (statut IN ('en_attente', 'examine', 'rejete')),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (produit_id, utilisateur_id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS favoris (
      utilisateur_id INTEGER NOT NULL
        REFERENCES utilisateurs(id) ON DELETE CASCADE,
      produit_id INTEGER NOT NULL
        REFERENCES produits(id) ON DELETE CASCADE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (utilisateur_id, produit_id)
    )
  `);

  console.log("Base de données DIAAY-MA initialisée.");
}

// =====================================
// 5. AUTHENTIFICATION
// =====================================

function creerToken(utilisateur) {
  if (!process.env.JWT_SECRET) {
    throw new Error("La variable JWT_SECRET manque dans Render.");
  }

  return jwt.sign(
    { id: utilisateur.id },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );
}

async function authentifier(req, res, next) {
  try {
    const authorization = req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "Connexion nécessaire pour effectuer cette action."
      });
    }

    const token = authorization.slice(7);

    if (!process.env.JWT_SECRET) {
      return res.status(500).json({
        error: "Configuration de sécurité manquante."
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const result = await pool.query(
      `SELECT id, nom, telephone, role
       FROM utilisateurs
       WHERE id = $1`,
      [decoded.id]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        error: "Compte introuvable. Reconnecte-toi."
      });
    }

    req.utilisateur = result.rows[0];
    next();

  } catch (error) {
    return res.status(401).json({
      error: "Session invalide ou expirée. Reconnecte-toi."
    });
  }
}

function vendeurSeulement(req, res, next) {
  if (!req.utilisateur || req.utilisateur.role !== "vendeur") {
    return res.status(403).json({
      error: "Seuls les vendeurs peuvent publier une annonce."
    });
  }

  next();
}

// =====================================
// 6. SÉCURITÉ ADMINISTRATEUR
// =====================================

function administrateurSeulement(req, res, next) {
  const telephoneAdmin = String(
    process.env.ADMIN_TELEPHONE || ""
  ).trim();

  if (!telephoneAdmin) {
    return res.status(503).json({
      error: "Administration non configurée dans Render."
    });
  }

  if (
    !req.utilisateur ||
    String(req.utilisateur.telephone).trim() !== telephoneAdmin
  ) {
    return res.status(403).json({
      error: "Accès réservé à l'administrateur."
    });
  }

  next();
}

// =====================================
// 7. INSCRIPTION
// =====================================

app.post("/api/auth/register", async (req, res) => {
  try {
    const {
      nom,
      telephone,
      mot_de_passe,
      role
    } = req.body;

    if (!nom || !telephone || !mot_de_passe || !role) {
      return res.status(400).json({
        error: "Tous les champs sont obligatoires."
      });
    }

    if (String(mot_de_passe).length < 8) {
      return res.status(400).json({
        error: "Le mot de passe doit contenir au moins 8 caractères."
      });
    }

    if (!["acheteur", "vendeur"].includes(role)) {
      return res.status(400).json({
        error: "Type de compte invalide."
      });
    }

    const nomPropre = String(nom).trim();
    const telephonePropre = String(telephone).trim();

    if (!nomPropre || !telephonePropre) {
      return res.status(400).json({
        error: "Nom ou téléphone invalide."
      });
    }

    const motDePasseHash = await bcrypt.hash(
      mot_de_passe,
      12
    );

    const result = await pool.query(
      `INSERT INTO utilisateurs
       (nom, telephone, mot_de_passe, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, nom, telephone, role`,
      [
        nomPropre,
        telephonePropre,
        motDePasseHash,
        role
      ]
    );

    const utilisateur = result.rows[0];
    const token = creerToken(utilisateur);

    res.status(201).json({
      message: "Compte créé avec succès.",
      token,
      user: utilisateur
    });

  } catch (error) {
    console.error("Erreur inscription :", error.message);

    if (error.code === "23505") {
      return res.status(409).json({
        error: "Ce numéro de téléphone possède déjà un compte."
      });
    }

    res.status(500).json({
      error: "Impossible de créer le compte."
    });
  }
});

// =====================================
// 8. CONNEXION
// =====================================

app.post("/api/auth/login", async (req, res) => {
  try {
    const {
      telephone,
      mot_de_passe
    } = req.body;

    if (!telephone || !mot_de_passe) {
      return res.status(400).json({
        error: "Téléphone et mot de passe obligatoires."
      });
    }

    const result = await pool.query(
      `SELECT id, nom, telephone, mot_de_passe, role
       FROM utilisateurs
       WHERE telephone = $1`,
      [String(telephone).trim()]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        error: "Téléphone ou mot de passe incorrect."
      });
    }

    const utilisateur = result.rows[0];

    const motDePasseValide = await bcrypt.compare(
      mot_de_passe,
      utilisateur.mot_de_passe
    );

    if (!motDePasseValide) {
      return res.status(401).json({
        error: "Téléphone ou mot de passe incorrect."
      });
    }

    const user = {
      id: utilisateur.id,
      nom: utilisateur.nom,
      telephone: utilisateur.telephone,
      role: utilisateur.role
    };

    const token = creerToken(user);

    res.json({
      message: "Connexion réussie.",
      token,
      user
    });

  } catch (error) {
    console.error("Erreur connexion :", error.message);

    res.status(500).json({
      error: "Erreur pendant la connexion."
    });
  }
});

// =====================================
// 9. COMPTE CONNECTÉ
// =====================================

app.get("/api/auth/me", authentifier, (req, res) => {
  res.json({
    user: req.utilisateur
  });
});

// =====================================
// 10. SANTÉ DU SERVEUR
// =====================================

app.get("/api/health", async (req, res) => {
  let database = "déconnecté";

  try {
    await pool.query("SELECT 1");
    database = "connecté";
  } catch (error) {
    console.error("Erreur PostgreSQL :", error.message);
  }

  res.json({
    service: "DIAAY-MA",
    status: "en ligne",
    database,
    imageStorage: imageStorageConfigured
      ? "configuration présente"
      : "non configuré",
    accounts: "activés",
    maxPhotosParAnnonce: 3,
    reports: "activés",
    favorites: "activés",
    administration: process.env.ADMIN_TELEPHONE
      ? "configurée"
      : "non configurée",
    message: "Bienvenue sur la marketplace du Sénégal 🇸🇳"
  });
});

// =====================================
// 11. CATÉGORIES
// =====================================

app.get("/api/categories", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT categorie
       FROM produits
       WHERE categorie IS NOT NULL
       ORDER BY categorie`
    );

    res.json(result.rows.map(row => row.categorie));

  } catch (error) {
    console.error("Erreur catégories :", error.message);

    res.status(500).json({
      error: "Impossible de charger les catégories."
    });
  }
});

// =====================================
// 12. LISTE DES ANNONCES
// =====================================

app.get("/api/products", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
        id,
        nom,
        description,
        prix,
        categorie,
        telephone_vendeur,
        image_url,
        image_urls,
        utilisateur_id,
        created_at
       FROM produits
       ORDER BY created_at DESC`
    );

    res.json(result.rows);

  } catch (error) {
    console.error("Erreur produits :", error.message);

    res.status(500).json({
      error: "Impossible de charger les annonces."
    });
  }
});

// =====================================
// 13. FAVORIS
// =====================================

app.get(
  "/api/favorites",
  authentifier,
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT
          p.*,
          f.created_at AS date_ajout_favori
         FROM favoris f
         INNER JOIN produits p
           ON p.id = f.produit_id
         WHERE f.utilisateur_id = $1
         ORDER BY f.created_at DESC`,
        [req.utilisateur.id]
      );

      res.json({
        total: result.rows.length,
        favoris: result.rows
      });

    } catch (error) {
      console.error("Erreur favoris :", error.message);

      res.status(500).json({
        error: "Impossible de charger tes favoris."
      });
    }
  }
);

app.post(
  "/api/products/:id/favorite",
  authentifier,
  async (req, res) => {
    try {
      const productId = Number(req.params.id);

      if (!Number.isInteger(productId) || productId <= 0) {
        return res.status(400).json({
          error: "Identifiant d'annonce invalide."
        });
      }

      const produit = await pool.query(
        `SELECT id FROM produits WHERE id = $1`,
        [productId]
      );

      if (produit.rows.length === 0) {
        return res.status(404).json({
          error: "Cette annonce n'existe plus."
        });
      }

      const result = await pool.query(
        `INSERT INTO favoris (utilisateur_id, produit_id)
         VALUES ($1, $2)
         ON CONFLICT (utilisateur_id, produit_id)
         DO NOTHING
         RETURNING produit_id`,
        [req.utilisateur.id, productId]
      );

      res.json({
        message: result.rows.length > 0
          ? "Annonce ajoutée à tes favoris."
          : "Cette annonce est déjà dans tes favoris.",
        favori: true
      });

    } catch (error) {
      console.error("Erreur ajout favori :", error.message);

      res.status(500).json({
        error: "Impossible d'ajouter cette annonce aux favoris."
      });
    }
  }
);

app.delete(
  "/api/products/:id/favorite",
  authentifier,
  async (req, res) => {
    try {
      const productId = Number(req.params.id);

      if (!Number.isInteger(productId) || productId <= 0) {
        return res.status(400).json({
          error: "Identifiant d'annonce invalide."
        });
      }

      await pool.query(
        `DELETE FROM favoris
         WHERE utilisateur_id = $1
         AND produit_id = $2`,
        [req.utilisateur.id, productId]
      );

      res.json({
        message: "Annonce retirée de tes favoris.",
        favori: false
      });

    } catch (error) {
      console.error("Erreur suppression favori :", error.message);

      res.status(500).json({
        error: "Impossible de retirer cette annonce des favoris."
      });
    }
  }
);

// =====================================
// 14. ENVOI PHOTO CLOUDINARY
// =====================================

async function envoyerPhotoCloudinary(
  buffer,
  mimetype,
  nomFichier
) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;

  if (!cloudName) {
    throw new Error(
      "Nom du nuage Cloudinary manquant dans Render."
    );
  }

  const formulaire = new FormData();

  const photo = new Blob([buffer], {
    type: mimetype
  });

  formulaire.append(
    "file",
    photo,
    nomFichier || "photo-produit"
  );

  formulaire.append(
    "upload_preset",
    CLOUDINARY_PRESET
  );

  const url =
    `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`;

  const reponse = await fetch(url, {
    method: "POST",
    body: formulaire
  });

  const resultat = await reponse.json();

  if (!reponse.ok) {
    throw new Error(
      resultat.error?.message ||
      "Échec de l'envoi de la photo à Cloudinary."
    );
  }

  if (!resultat.secure_url) {
    throw new Error(
      "Cloudinary n'a pas retourné de lien pour la photo."
    );
  }

  return resultat.secure_url;
}

// =====================================
// 15. PUBLICATION D'UNE ANNONCE
// =====================================

app.post(
  "/api/products",
  authentifier,
  vendeurSeulement,
  upload.fields([
    { name: "photos", maxCount: 3 },
    { name: "photo", maxCount: 1 }
  ]),
  async (req, res) => {
    try {
      const {
        nom,
        description,
        prix,
        categorie,
        image_url
      } = req.body;

      if (!nom || !prix || !categorie) {
        return res.status(400).json({
          error: "Nom, prix et catégorie sont obligatoires."
        });
      }

      const prixNombre = Number(prix);

      if (!Number.isFinite(prixNombre) || prixNombre <= 0) {
        return res.status(400).json({
          error: "Le prix doit être un nombre supérieur à zéro."
        });
      }

      const fichiers = [
        ...(req.files?.photos || []),
        ...(req.files?.photo || [])
      ];

      if (fichiers.length > 3) {
        return res.status(400).json({
          error: "Tu peux ajouter 3 photos maximum par annonce."
        });
      }

      let images = [];

      if (fichiers.length > 0) {
        if (!imageStorageConfigured) {
          return res.status(500).json({
            error: "Le stockage des photos n'est pas configuré."
          });
        }

        images = await Promise.all(
          fichiers.map(fichier =>
            envoyerPhotoCloudinary(
              fichier.buffer,
              fichier.mimetype,
              fichier.originalname
            )
          )
        );

      } else if (image_url) {
        images = [String(image_url)];
      }

      const imagePrincipale = images[0] || null;

      const result = await pool.query(
        `INSERT INTO produits
         (
           nom,
           description,
           prix,
           categorie,
           telephone_vendeur,
           image_url,
           image_urls,
           utilisateur_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          String(nom).trim(),
          description || "",
          prixNombre,
          categorie,
          req.utilisateur.telephone,
          imagePrincipale,
          images,
          req.utilisateur.id
        ]
      );

      res.status(201).json({
        message: "Annonce publiée avec succès.",
        product: result.rows[0]
      });

    } catch (error) {
      console.error("Erreur publication :", error.message);

      res.status(500).json({
        error: error.message ||
          "Impossible de publier cette annonce."
      });
    }
  }
);

// =====================================
// 16. SIGNALER UNE ANNONCE
// =====================================

app.post(
  "/api/products/:id/report",
  authentifier,
  async (req, res) => {
    try {
      const productId = Number(req.params.id);

      const motifsAutorises = [
        "Contenu interdit ou illégal",
        "Annonce frauduleuse ou arnaque",
        "Fausse information",
        "Produit contrefait",
        "Annonce en double",
        "Autre"
      ];

      const motif = String(req.body.motif || "").trim();
      const details = String(req.body.details || "").trim();

      if (!Number.isInteger(productId) || productId <= 0) {
        return res.status(400).json({
          error: "Identifiant d'annonce invalide."
        });
      }

      if (!motifsAutorises.includes(motif)) {
        return res.status(400).json({
          error: "Choisis un motif de signalement valide."
        });
      }

      if (details.length > 1000) {
        return res.status(400).json({
          error: "Les détails ne doivent pas dépasser 1 000 caractères."
        });
      }

      const produit = await pool.query(
        `SELECT id, utilisateur_id
         FROM produits
         WHERE id = $1`,
        [productId]
      );

      if (produit.rows.length === 0) {
        return res.status(404).json({
          error: "Cette annonce n'existe plus."
        });
      }

      if (
        produit.rows[0].utilisateur_id &&
        Number(produit.rows[0].utilisateur_id) ===
          Number(req.utilisateur.id)
      ) {
        return res.status(403).json({
          error: "Tu ne peux pas signaler ta propre annonce."
        });
      }

      await pool.query(
        `INSERT INTO signalements
         (produit_id, utilisateur_id, motif, details)
         VALUES ($1, $2, $3, $4)`,
        [
          productId,
          req.utilisateur.id,
          motif,
          details
        ]
      );

      res.status(201).json({
        message: "Merci. Ton signalement a été envoyé à l'équipe DIAAY-MA."
      });

    } catch (error) {
      if (error.code === "23505") {
        return res.status(409).json({
          error: "Tu as déjà signalé cette annonce."
        });
      }

      console.error("Erreur signalement :", error.message);

      res.status(500).json({
        error: "Impossible d'enregistrer le signalement."
      });
    }
  }
);

// =====================================
// 17. ESPACE ADMINISTRATEUR
// =====================================

// Vérifier l'accès administrateur
app.get(
  "/api/admin/me",
  authentifier,
  administrateurSeulement,
  (req, res) => {
    res.json({
      message: "Bienvenue dans l'administration DIAAY-MA.",
      admin: req.utilisateur
    });
  }
);

// Consulter tous les signalements
app.get(
  "/api/admin/reports",
  authentifier,
  administrateurSeulement,
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT
          s.id AS signalement_id,
          s.id AS id,
          s.produit_id,
          s.utilisateur_id AS signaleur_id,
          s.motif,
          s.details,
          s.statut,

          -- Plusieurs noms de champs pour compatibilité avec index.html
          s.created_at AS date_signalement,
          s.created_at AS created_at,
          s.created_at AS date_creation,
          s.created_at AS createdAt,
          s.created_at AS date,

          p.nom AS produit_nom,
          p.nom AS nom_produit,
          p.nom AS product_name,
          p.description AS produit_description,
          p.prix AS produit_prix,
          p.categorie AS produit_categorie,
          p.image_url,
          p.image_urls,
          p.telephone_vendeur,
          p.utilisateur_id AS vendeur_id,

          u.nom AS nom_signaleur,
          u.nom AS utilisateur_nom,
          u.nom AS reporter_nom,
          u.nom AS nom_utilisateur,
          u.nom AS signaleur_nom,

          u.telephone AS telephone_signaleur,
          u.telephone AS reporter_telephone

        FROM signalements s

        LEFT JOIN produits p
          ON p.id = s.produit_id

        LEFT JOIN utilisateurs u
          ON u.id = s.utilisateur_id

        ORDER BY
          CASE
            WHEN s.statut = 'en_attente' THEN 0
            ELSE 1
          END,
          s.created_at DESC
      `);

      res.json({
        total: result.rows.length,
        signalements: result.rows
      });

    } catch (error) {
      console.error(
        "Erreur administration :",
        error.message
      );

      res.status(500).json({
        error: "Impossible de charger les signalements."
      });
    }
  }
);

// Examiner ou rejeter un signalement
app.patch(
  "/api/admin/reports/:id",
  authentifier,
  administrateurSeulement,
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      const statut = String(req.body.statut || "").trim();

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          error: "Identifiant de signalement invalide."
        });
      }

      if (!["examine", "rejete"].includes(statut)) {
        return res.status(400).json({
          error: "Statut invalide."
        });
      }

      const result = await pool.query(
        `UPDATE signalements
         SET statut = $1
         WHERE id = $2
         RETURNING id, statut`,
        [statut, id]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          error: "Signalement introuvable."
        });
      }

      res.json({
        message: "Signalement mis à jour.",
        signalement: result.rows[0]
      });

    } catch (error) {
      console.error("Erreur mise à jour :", error.message);

      res.status(500).json({
        error: "Impossible de modifier ce signalement."
      });
    }
  }
);

// Supprimer une annonce
app.delete(
  "/api/admin/products/:id",
  authentifier,
  administrateurSeulement,
  async (req, res) => {
    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          error: "Identifiant d'annonce invalide."
        });
      }

      const result = await pool.query(
        `DELETE FROM produits
         WHERE id = $1
         RETURNING id, nom`,
        [id]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          error: "Annonce introuvable."
        });
      }

      res.json({
        message: "Annonce supprimée avec succès.",
        produit: result.rows[0]
      });

    } catch (error) {
      console.error("Erreur suppression :", error.message);

      res.status(500).json({
        error: "Impossible de supprimer cette annonce."
      });
    }
  }
);

// =====================================
// 18. GESTION DES ERREURS
// =====================================

app.use((error, req, res, next) => {
  console.error("Erreur serveur :", error.message);

  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        error: "Chaque photo ne doit pas dépasser 5 Mo."
      });
    }

    if (
      error.code === "LIMIT_FILE_COUNT" ||
      error.code === "LIMIT_UNEXPECTED_FILE"
    ) {
      return res.status(400).json({
        error: "Tu peux ajouter 3 photos maximum par annonce."
      });
    }
  }

  if (
    error.message &&
    error.message.includes("Format accepté")
  ) {
    return res.status(400).json({
      error: error.message
    });
  }

  res.status(500).json({
    error: error.message ||
      "Une erreur est survenue sur le serveur."
  });
});

// =====================================
// 19. SITE WEB
// =====================================

app.get("/", (req, res) => {
  res.sendFile(
    path.join(__dirname, "index.html")
  );
});

// =====================================
// 20. DÉMARRAGE
// =====================================

async function demarrerServeur() {
  try {
    await initialiserBaseDeDonnees();

    app.listen(PORT, "0.0.0.0", () => {
      console.log(
        "DIAAY-MA est démarré sur le port " + PORT
      );
    });

  } catch (error) {
    console.error(
      "Impossible de démarrer DIAAY-MA :",
      error.message
    );

    process.exit(1);
  }
}

demarrerServeur();
