
const express = require("express");
const path = require("path");
const crypto = require("crypto");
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

pool.on("error", (error) => {
  console.error("Erreur PostgreSQL inattendue :", error.message);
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
// 4. OUTILS
// =====================================

function nombreValide(value) {
  const number = Number(value);

  return Number.isInteger(number) && number > 0
    ? number
    : null;
}

function textePropre(value) {
  return String(value || "").trim();
}

// =====================================
// 5. INITIALISATION DE LA BASE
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
    ADD COLUMN IF NOT EXISTS description TEXT
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS categorie VARCHAR(100)
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS telephone_vendeur VARCHAR(30)
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS image_url TEXT
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS image_urls TEXT[] DEFAULT '{}'
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS utilisateur_id
    INTEGER REFERENCES utilisateurs(id) ON DELETE SET NULL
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

  // Codes temporaires d'inscription.
  // Les codes sont stockés sous forme hachée.

  await pool.query(`
    CREATE TABLE IF NOT EXISTS inscriptions_en_attente (
      telephone VARCHAR(30) PRIMARY KEY,
      nom VARCHAR(100) NOT NULL,
      mot_de_passe TEXT NOT NULL,
      role VARCHAR(20) NOT NULL
        CHECK (role IN ('acheteur', 'vendeur')),
      code_hash TEXT NOT NULL,
      tentatives INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_produits_created_at
    ON produits(created_at DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_signalements_created_at
    ON signalements(created_at DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_signalements_statut
    ON signalements(statut)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_inscriptions_expires
    ON inscriptions_en_attente(expires_at)
  `);

  console.log("Base de données DIAAY-MA initialisée.");
}

// =====================================
// 6. AUTHENTIFICATION
// =====================================

function creerToken(utilisateur) {
  if (!process.env.JWT_SECRET) {
    throw new Error(
      "La variable JWT_SECRET manque dans Render."
    );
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

    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET
    );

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

    return next();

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

  return next();
}

// =====================================
// 7. SÉCURITÉ ADMINISTRATEUR
// =====================================

function administrateurSeulement(req, res, next) {
  const telephoneAdmin = textePropre(
    process.env.ADMIN_TELEPHONE
  );

  if (!telephoneAdmin) {
    return res.status(503).json({
      error: "Administration non configurée dans Render."
    });
  }

  if (
    !req.utilisateur ||
    textePropre(req.utilisateur.telephone) !== telephoneAdmin
  ) {
    return res.status(403).json({
      error: "Accès réservé à l'administrateur."
    });
  }

  return next();
}

// =====================================
// 8. INSCRIPTION EN DEUX ÉTAPES
// =====================================

// ÉTAPE 1 : créer une demande et générer un code

app.post("/api/auth/register/start", async (req, res) => {
  try {
    const {
      nom,
      telephone,
      mot_de_passe,
      role
    } = req.body;

    const nomPropre = textePropre(nom);
    const telephonePropre = textePropre(telephone);
    const motDePasse = String(mot_de_passe || "");

    if (!nomPropre || !telephonePropre || !motDePasse || !role) {
      return res.status(400).json({
        error: "Tous les champs sont obligatoires."
      });
    }

    if (nomPropre.length > 100) {
      return res.status(400).json({
        error: "Le nom est trop long."
      });
    }

    if (
      telephonePropre.length < 6 ||
      telephonePropre.length > 30
    ) {
      return res.status(400).json({
        error: "Le numéro de téléphone est invalide."
      });
    }

    if (motDePasse.length < 8) {
      return res.status(400).json({
        error: "Le mot de passe doit contenir au moins 8 caractères."
      });
    }

    if (!["acheteur", "vendeur"].includes(role)) {
      return res.status(400).json({
        error: "Type de compte invalide."
      });
    }

    // Vérifier si un compte existe déjà.

    const compteExistant = await pool.query(
      `SELECT id FROM utilisateurs WHERE telephone = $1`,
      [telephonePropre]
    );

    if (compteExistant.rows.length > 0) {
      return res.status(409).json({
        error: "Ce numéro de téléphone possède déjà un compte."
      });
    }

    // Éviter les demandes répétées trop rapprochées.

    const demandeRecente = await pool.query(
      `SELECT telephone
       FROM inscriptions_en_attente
       WHERE telephone = $1
       AND created_at > NOW() - INTERVAL '30 seconds'`,
      [telephonePropre]
    );

    if (demandeRecente.rows.length > 0) {
      return res.status(429).json({
        error: "Patiente 30 secondes avant de demander un nouveau code."
      });
    }

    // Générer un code aléatoire à 6 chiffres.

    const code = String(
      crypto.randomInt(100000, 1000000)
    );

    // Ne conserver que le hash du code en base.

    const codeHash = await bcrypt.hash(code, 10);

    const motDePasseHash = await bcrypt.hash(
      motDePasse,
      12
    );

    await pool.query(
      `INSERT INTO inscriptions_en_attente
       (
         telephone,
         nom,
         mot_de_passe,
         role,
         code_hash,
         tentatives,
         expires_at,
         created_at
       )
       VALUES (
         $1, $2, $3, $4, $5, 0,
         NOW() + INTERVAL '5 minutes',
         NOW()
       )
       ON CONFLICT (telephone)
       DO UPDATE SET
         nom = EXCLUDED.nom,
         mot_de_passe = EXCLUDED.mot_de_passe,
         role = EXCLUDED.role,
         code_hash = EXCLUDED.code_hash,
         tentatives = 0,
         expires_at = EXCLUDED.expires_at,
         created_at = NOW()`,
      [
        telephonePropre,
        nomPropre,
        motDePasseHash,
        role,
        codeHash
      ]
    );

    // MODE DÉMONSTRATION :
    // Le code est retourné à l'écran.
    // Aucun SMS n'est envoyé.

    return res.status(200).json({
      message: "Code de démonstration généré.",
      demo_code: code,
      expires_in_seconds: 300,
      demo_notice:
        "Mode démonstration : aucun SMS envoyé. Ce code ne prouve pas la propriété du numéro de téléphone."
    });

  } catch (error) {
    console.error(
      "Erreur début inscription :",
      error.message
    );

    return res.status(500).json({
      error: "Impossible de commencer l'inscription."
    });
  }
});

// ÉTAPE 2 : vérifier le code et créer le compte

app.post("/api/auth/register/verify", async (req, res) => {
  const client = await pool.connect();

  let transactionOuverte = false;

  try {
    const telephone = textePropre(req.body.telephone);
    const code = textePropre(req.body.code);

    if (!telephone || !/^\d{6}$/.test(code)) {
      return res.status(400).json({
        error: "Saisis un numéro et un code valide de 6 chiffres."
      });
    }

    await client.query("BEGIN");
    transactionOuverte = true;

    const demande = await client.query(
      `SELECT *
       FROM inscriptions_en_attente
       WHERE telephone = $1
       FOR UPDATE`,
      [telephone]
    );

    if (demande.rows.length === 0) {
      await client.query("COMMIT");
      transactionOuverte = false;

      return res.status(404).json({
        error: "Aucune inscription en attente. Recommence l'inscription."
      });
    }

    const inscription = demande.rows[0];

    // Vérifier l'expiration.

    if (new Date(inscription.expires_at).getTime() <= Date.now()) {
      await client.query(
        `DELETE FROM inscriptions_en_attente
         WHERE telephone = $1`,
        [telephone]
      );

      await client.query("COMMIT");
      transactionOuverte = false;

      return res.status(410).json({
        error: "Le code a expiré. Demande un nouveau code."
      });
    }

    // Maximum 5 tentatives.

    if (Number(inscription.tentatives) >= 5) {
      await client.query(
        `DELETE FROM inscriptions_en_attente
         WHERE telephone = $1`,
        [telephone]
      );

      await client.query("COMMIT");
      transactionOuverte = false;

      return res.status(429).json({
        error: "Trop de tentatives. Recommence l'inscription."
      });
    }

    const codeValide = await bcrypt.compare(
      code,
      inscription.code_hash
    );

    if (!codeValide) {
      const nouvellesTentatives =
        Number(inscription.tentatives) + 1;

      if (nouvellesTentatives >= 5) {
        await client.query(
          `DELETE FROM inscriptions_en_attente
           WHERE telephone = $1`,
          [telephone]
        );

        await client.query("COMMIT");
        transactionOuverte = false;

        return res.status(429).json({
          error: "5 tentatives incorrectes. Recommence l'inscription."
        });
      }

      await client.query(
        `UPDATE inscriptions_en_attente
         SET tentatives = $1
         WHERE telephone = $2`,
        [nouvellesTentatives, telephone]
      );

      await client.query("COMMIT");
      transactionOuverte = false;

      return res.status(400).json({
        error: "Code incorrect.",
        tentatives_restantes: 5 - nouvellesTentatives
      });
    }

    // Vérifier une dernière fois que le compte n'existe pas.

    const compteExistant = await client.query(
      `SELECT id FROM utilisateurs WHERE telephone = $1`,
      [telephone]
    );

    if (compteExistant.rows.length > 0) {
      await client.query(
        `DELETE FROM inscriptions_en_attente
         WHERE telephone = $1`,
        [telephone]
      );

      await client.query("COMMIT");
      transactionOuverte = false;

      return res.status(409).json({
        error: "Ce numéro possède déjà un compte."
      });
    }

    // Créer le compte après vérification du code.

    const resultat = await client.query(
      `INSERT INTO utilisateurs
       (nom, telephone, mot_de_passe, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, nom, telephone, role`,
      [
        inscription.nom,
        inscription.telephone,
        inscription.mot_de_passe,
        inscription.role
      ]
    );

    const utilisateur = resultat.rows[0];

    // Consommer le code : il ne peut plus être réutilisé.

    await client.query(
      `DELETE FROM inscriptions_en_attente
       WHERE telephone = $1`,
      [telephone]
    );

    await client.query("COMMIT");
    transactionOuverte = false;

    const token = creerToken(utilisateur);

    return res.status(201).json({
      message: "Compte créé avec succès.",
      token,
      user: utilisateur
    });

  } catch (error) {
    if (transactionOuverte) {
      await client.query("ROLLBACK").catch(() => {});
    }

    console.error(
      "Erreur vérification inscription :",
      error.message
    );

    if (error.code === "23505") {
      return res.status(409).json({
        error: "Ce numéro de téléphone possède déjà un compte."
      });
    }

    return res.status(500).json({
      error: "Impossible de vérifier le code ou de créer le compte."
    });

  } finally {
    client.release();
  }
});

// Désactiver l'ancienne inscription directe.

app.post("/api/auth/register", (req, res) => {
  return res.status(410).json({
    error: "L'inscription directe est désactivée. Utilise le système de vérification en deux étapes."
  });
});

// =====================================
// 9. CONNEXION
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
      [textePropre(telephone)]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        error: "Téléphone ou mot de passe incorrect."
      });
    }

    const utilisateur = result.rows[0];

    const motDePasseValide = await bcrypt.compare(
      String(mot_de_passe),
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

    return res.json({
      message: "Connexion réussie.",
      token,
      user
    });

  } catch (error) {
    console.error("Erreur connexion :", error.message);

    return res.status(500).json({
      error: "Erreur pendant la connexion."
    });
  }
});

// =====================================
// 10. COMPTE CONNECTÉ
// =====================================

app.get("/api/auth/me", authentifier, (req, res) => {
  res.json({
    user: req.utilisateur
  });
});

// =====================================
// 11. SANTÉ DU SERVEUR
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
    registrationVerification: "code de démonstration activé",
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
// 12. CATÉGORIES
// =====================================

app.get("/api/categories", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT categorie
       FROM produits
       WHERE categorie IS NOT NULL
       AND categorie <> ''
       ORDER BY categorie`
    );

    return res.json(
      result.rows.map(row => row.categorie)
    );

  } catch (error) {
    console.error("Erreur catégories :", error.message);

    return res.status(500).json({
      error: "Impossible de charger les catégories."
    });
  }
});

// =====================================
// 13. LISTE DES ANNONCES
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

    return res.json(result.rows);

  } catch (error) {
    console.error("Erreur produits :", error.message);

    return res.status(500).json({
      error: "Impossible de charger les annonces."
    });
  }
});

// =====================================
// 14. FAVORIS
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

      return res.json({
        total: result.rows.length,
        favoris: result.rows
      });

    } catch (error) {
      console.error("Erreur favoris :", error.message);

      return res.status(500).json({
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
      const productId = nombreValide(req.params.id);

      if (!productId) {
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

      return res.json({
        message: result.rows.length > 0
          ? "Annonce ajoutée à tes favoris."
          : "Cette annonce est déjà dans tes favoris.",
        favori: true
      });

    } catch (error) {
      console.error("Erreur ajout favori :", error.message);

      return res.status(500).json({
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
      const productId = nombreValide(req.params.id);

      if (!productId) {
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

      return res.json({
        message: "Annonce retirée de tes favoris.",
        favori: false
      });

    } catch (error) {
      console.error("Erreur suppression favori :", error.message);

      return res.status(500).json({
        error: "Impossible de retirer cette annonce des favoris."
      });
    }
  }
);

// =====================================
// 15. ENVOI PHOTO CLOUDINARY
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
// 16. PUBLICATION D'UNE ANNONCE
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

      const nomPropre = textePropre(nom);
      const categoriePropre = textePropre(categorie);

      if (!nomPropre || !prix || !categoriePropre) {
        return res.status(400).json({
          error: "Nom, prix et catégorie sont obligatoires."
        });
      }

      if (nomPropre.length > 120) {
        return res.status(400).json({
          error: "Le nom de l'annonce est trop long."
        });
      }

      if (categoriePropre.length > 100) {
        return res.status(400).json({
          error: "La catégorie est trop longue."
        });
      }

      if (String(description || "").length > 5000) {
        return res.status(400).json({
          error: "La description ne doit pas dépasser 5 000 caractères."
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
          nomPropre,
          textePropre(description),
          prixNombre,
          categoriePropre,
          req.utilisateur.telephone,
          imagePrincipale,
          images,
          req.utilisateur.id
        ]
      );

      return res.status(201).json({
        message: "Annonce publiée avec succès.",
        product: result.rows[0]
      });

    } catch (error) {
      console.error("Erreur publication :", error.message);

      return res.status(500).json({
        error: error.message ||
          "Impossible de publier cette annonce."
      });
    }
  }
);

// =====================================
// 16 BIS. MES ANNONCES : LISTER, MODIFIER, SUPPRIMER
// =====================================

// Afficher uniquement les annonces du vendeur connecté.

app.get(
  "/api/my-products",
  authentifier,
  vendeurSeulement,
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT *
         FROM produits
         WHERE utilisateur_id = $1
         ORDER BY created_at DESC`,
        [req.utilisateur.id]
      );

      return res.json({
        total: result.rows.length,
        produits: result.rows
      });

    } catch (error) {
      console.error("Erreur mes annonces :", error.message);

      return res.status(500).json({
        error: "Impossible de charger tes annonces."
      });
    }
  }
);

// Fonction commune pour modifier une annonce.

async function modifierMonAnnonce(req, res) {
  try {
    const productId = nombreValide(req.params.id);

    if (!productId) {
      return res.status(400).json({
        error: "Identifiant d'annonce invalide."
      });
    }

    // Vérifier que l'annonce appartient au vendeur connecté.

    const annonce = await pool.query(
      `SELECT *
       FROM produits
       WHERE id = $1
       AND utilisateur_id = $2`,
      [productId, req.utilisateur.id]
    );

    if (annonce.rows.length === 0) {
      return res.status(404).json({
        error: "Annonce introuvable ou tu ne possèdes pas cette annonce."
      });
    }

    const ancienne = annonce.rows[0];

    const nom = req.body.nom !== undefined
      ? textePropre(req.body.nom)
      : ancienne.nom;

    const description = req.body.description !== undefined
      ? textePropre(req.body.description)
      : ancienne.description || "";

    const categorie = req.body.categorie !== undefined
      ? textePropre(req.body.categorie)
      : ancienne.categorie || "";

    const prix = req.body.prix !== undefined
      ? Number(req.body.prix)
      : Number(ancienne.prix);

    if (!nom || nom.length > 120) {
      return res.status(400).json({
        error: "Le nom est obligatoire et ne doit pas dépasser 120 caractères."
      });
    }

    if (!categorie || categorie.length > 100) {
      return res.status(400).json({
        error: "La catégorie est obligatoire et ne doit pas dépasser 100 caractères."
      });
    }

    if (!Number.isFinite(prix) || prix <= 0) {
      return res.status(400).json({
        error: "Le prix doit être supérieur à zéro."
      });
    }

    if (description.length > 5000) {
      return res.status(400).json({
        error: "La description ne doit pas dépasser 5 000 caractères."
      });
    }

    // Conserver les anciennes photos si aucune nouvelle photo n'est envoyée.

    let images = Array.isArray(ancienne.image_urls)
      ? ancienne.image_urls
      : [];

    if (images.length === 0 && ancienne.image_url) {
      images = [ancienne.image_url];
    }

    const fichiers = [
      ...(req.files?.photos || []),
      ...(req.files?.photo || [])
    ];

    if (fichiers.length > 3) {
      return res.status(400).json({
        error: "Tu peux ajouter 3 photos maximum."
      });
    }

    // Si de nouvelles photos sont envoyées, elles remplacent les anciennes.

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

    } else if (req.body.image_url !== undefined) {
      const nouvelleImage = textePropre(req.body.image_url);
      images = nouvelleImage ? [nouvelleImage] : [];
    }

    const imagePrincipale = images[0] || null;

    // La condition utilisateur_id protège encore l'annonce
    // au moment exact de la modification.

    const result = await pool.query(
      `UPDATE produits
       SET nom = $1,
           description = $2,
           prix = $3,
           categorie = $4,
           image_url = $5,
           image_urls = $6
       WHERE id = $7
       AND utilisateur_id = $8
       RETURNING *`,
      [
        nom,
        description,
        prix,
        categorie,
        imagePrincipale,
        images,
        productId,
        req.utilisateur.id
      ]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: "Annonce introuvable ou accès refusé."
      });
    }

    return res.json({
      message: "Ton annonce a été modifiée avec succès.",
      product: result.rows[0]
    });

  } catch (error) {
    console.error("Erreur modification annonce :", error.message);

    return res.status(500).json({
      error: "Impossible de modifier cette annonce."
    });
  }
}

// Modifier une annonce avec PATCH ou PUT.

app.patch(
  "/api/products/:id",
  authentifier,
  vendeurSeulement,
  upload.fields([
    { name: "photos", maxCount: 3 },
    { name: "photo", maxCount: 1 }
  ]),
  modifierMonAnnonce
);

app.put(
  "/api/products/:id",
  authentifier,
  vendeurSeulement,
  upload.fields([
    { name: "photos", maxCount: 3 },
    { name: "photo", maxCount: 1 }
  ]),
  modifierMonAnnonce
);

// Supprimer uniquement une annonce appartenant au vendeur connecté.

app.delete(
  "/api/products/:id",
  authentifier,
  vendeurSeulement,
  async (req, res) => {
    try {
      const productId = nombreValide(req.params.id);

      if (!productId) {
        return res.status(400).json({
          error: "Identifiant d'annonce invalide."
        });
      }

      const result = await pool.query(
        `DELETE FROM produits
         WHERE id = $1
         AND utilisateur_id = $2
         RETURNING id, nom`,
        [productId, req.utilisateur.id]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          error: "Annonce introuvable ou tu ne possèdes pas cette annonce."
        });
      }

      return res.json({
        message: "Ton annonce a été supprimée avec succès.",
        produit: result.rows[0]
      });

    } catch (error) {
      console.error("Erreur suppression annonce :", error.message);

      return res.status(500).json({
        error: "Impossible de supprimer cette annonce."
      });
    }
  }
);

// =====================================
// 17. SIGNALER UNE ANNONCE
// =====================================

app.post(
  "/api/products/:id/report",
  authentifier,
  async (req, res) => {
    try {
      const productId = nombreValide(req.params.id);

      const motifsAutorises = [
        "Contenu interdit ou illégal",
        "Annonce frauduleuse ou arnaque",
        "Fausse information",
        "Produit contrefait",
        "Annonce en double",
        "Autre"
      ];

      const motif = textePropre(req.body.motif);
      const details = textePropre(req.body.details);

      if (!productId) {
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

      return res.status(201).json({
        message: "Merci. Ton signalement a été envoyé à l'équipe DIAAY-MA."
      });

    } catch (error) {
      if (error.code === "23505") {
        return res.status(409).json({
          error: "Tu as déjà signalé cette annonce."
        });
      }

      console.error("Erreur signalement :", error.message);

      return res.status(500).json({
        error: "Impossible d'enregistrer le signalement."
      });
    }
  }
);

// =====================================
// 18. ESPACE ADMINISTRATEUR
// =====================================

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
          p.utilisateur_id AS vendeur_id,

          p.telephone_vendeur AS telephone_contact_vendeur,

          v.nom AS nom_vendeur,
          v.nom AS vendeur_nom,
          v.nom AS seller_name,
          v.telephone AS telephone_vendeur,
          v.telephone AS vendeur_telephone,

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

        LEFT JOIN utilisateurs v
          ON v.id = p.utilisateur_id

        ORDER BY
          CASE
            WHEN s.statut = 'en_attente' THEN 0
            WHEN s.statut = 'examine' THEN 1
            ELSE 2
          END,
          s.created_at DESC
      `);

      return res.json({
        total: result.rows.length,
        signalements: result.rows
      });

    } catch (error) {
      console.error(
        "Erreur administration :",
        error.message
      );

      return res.status(500).json({
        error: "Impossible de charger les signalements."
      });
    }
  }
);

app.patch(
  "/api/admin/reports/:id",
  authentifier,
  administrateurSeulement,
  async (req, res) => {
    try {
      const id = nombreValide(req.params.id);
      const statut = textePropre(req.body.statut);

      if (!id) {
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

      return res.json({
        message: "Signalement mis à jour.",
        signalement: result.rows[0]
      });

    } catch (error) {
      console.error("Erreur mise à jour :", error.message);

      return res.status(500).json({
        error: "Impossible de modifier ce signalement."
      });
    }
  }
);

app.delete(
  "/api/admin/products/:id",
  authentifier,
  administrateurSeulement,
  async (req, res) => {
    try {
      const id = nombreValide(req.params.id);

      if (!id) {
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

      return res.json({
        message: "Annonce supprimée avec succès.",
        produit: result.rows[0]
      });

    } catch (error) {
      console.error("Erreur suppression :", error.message);

      return res.status(500).json({
        error: "Impossible de supprimer cette annonce."
      });
    }
  }
);

// =====================================
// 19. GESTION DES ERREURS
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

  return res.status(500).json({
    error: "Une erreur est survenue sur le serveur."
  });
});

// =====================================
// 20. SITE WEB
// =====================================

app.get("/", (req, res) => {
  res.sendFile(
    path.join(__dirname, "index.html")
  );
});

// =====================================
// 21. DÉMARRAGE
// =====================================

async function demarrerServeur() {
  try {
    if (!process.env.DATABASE_URL) {
      throw new Error(
        "La variable DATABASE_URL manque dans Render."
      );
    }

    if (!process.env.JWT_SECRET) {
      throw new Error(
        "La variable JWT_SECRET manque dans Render."
      );
    }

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
