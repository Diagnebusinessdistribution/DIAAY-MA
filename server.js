
const express = require("express");
const path = require("path");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const cloudinary = require("cloudinary").v2;

const app = express();
const PORT = process.env.PORT || 3000;

// =====================================
// 1. CONFIGURATION GÉNÉRALE
// =====================================

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// =====================================
// 2. CONNEXION POSTGRESQL
// =====================================

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: false
});

// =====================================
// 3. CONFIGURATION CLOUDINARY CORRIGÉE
// =====================================

// Nettoyage des espaces accidentels dans Render
const CLOUDINARY_CLOUD_NAME =
  (process.env.CLOUDINARY_CLOUD_NAME || "").trim();

const CLOUDINARY_API_KEY =
  (process.env.CLOUDINARY_API_KEY || "").trim();

const CLOUDINARY_API_SECRET =
  (process.env.CLOUDINARY_API_SECRET || "").trim();

// Configuration Cloudinary
cloudinary.config({
  cloud_name: CLOUDINARY_CLOUD_NAME,
  api_key: CLOUDINARY_API_KEY,
  api_secret: CLOUDINARY_API_SECRET,
  secure: true
});

const imageStorageConfigured = Boolean(
  CLOUDINARY_CLOUD_NAME &&
  CLOUDINARY_API_KEY &&
  CLOUDINARY_API_SECRET
);

// Vérification sans afficher le secret
console.log(
  "Cloudinary :",
  imageStorageConfigured ? "configuration présente" : "configuration incomplète"
);

if (imageStorageConfigured) {
  console.log("Cloudinary Cloud Name :", CLOUDINARY_CLOUD_NAME);
  console.log(
    "Cloudinary API Key terminée par :",
    CLOUDINARY_API_KEY.slice(-4)
  );
}

// =====================================
// 4. CONFIGURATION DES PHOTOS
// =====================================

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024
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
// 5. CRÉATION DES TABLES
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

  console.log("Base de données DIAAY-MA initialisée.");
}

// =====================================
// 6. AUTHENTIFICATION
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
// 7. INSCRIPTION
// =====================================

app.post("/api/auth/register", async (req, res) => {
  try {
    const { nom, telephone, mot_de_passe, role } = req.body;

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
    const { telephone, mot_de_passe } = req.body;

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
// 10. ÉTAT DU SERVEUR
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
      ? "configuré"
      : "non configuré",
    accounts: "activés",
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
// 12. AFFICHER LES PRODUITS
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
// 13. ENVOYER UNE PHOTO À CLOUDINARY
// =====================================

function envoyerPhotoCloudinary(buffer) {
  return new Promise((resolve, reject) => {
    if (!imageStorageConfigured) {
      return reject(
        new Error("Configuration Cloudinary incomplète.")
      );
    }

    const stream = cloudinary.uploader.upload_stream(
      {
        folder: "diaay-ma/produits",
        resource_type: "image",
        timeout: 120000
      },
      (error, result) => {
        if (error) {
          return reject(error);
        }

        if (!result || !result.secure_url) {
          return reject(
            new Error("Cloudinary n'a pas retourné de lien photo.")
          );
        }

        resolve(result.secure_url);
      }
    );

    stream.on("error", reject);
    stream.end(buffer);
  });
}

// =====================================
// 14. PUBLIER UN PRODUIT
// =====================================

app.post(
  "/api/products",
  authentifier,
  vendeurSeulement,
  upload.single("photo"),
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

      let imageFinale = image_url || null;

      if (req.file) {
        imageFinale = await envoyerPhotoCloudinary(
          req.file.buffer
        );
      }

      if (!imageFinale) {
        return res.status(400).json({
          error: "Ajoute une photo ou un lien d'image."
        });
      }

      const telephoneVendeur = req.utilisateur.telephone;
      const utilisateurId = req.utilisateur.id;

      const result = await pool.query(
        `INSERT INTO produits
         (
           nom,
           description,
           prix,
           categorie,
           telephone_vendeur,
           image_url,
           utilisateur_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          String(nom).trim(),
          description || "",
          prixNombre,
          categorie,
          telephoneVendeur,
          imageFinale,
          utilisateurId
        ]
      );

      res.status(201).json({
        message: "Annonce publiée avec succès.",
        product: result.rows[0]
      });

    } catch (error) {
      // On conserve le message technique dans les Logs,
      // sans exposer les secrets au visiteur.
      console.error(
        "Erreur publication :",
        error.message
      );

      res.status(500).json({
        error: "Impossible de publier cette annonce.",
        details: error.message
      });
    }
  }
);

// =====================================
// 15. GESTION DES ERREURS
// =====================================

app.use((error, req, res, next) => {
  console.error("Erreur serveur :", error.message);

  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        error: "La photo ne doit pas dépasser 5 Mo."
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
    error: "Une erreur est survenue sur le serveur."
  });
});

// =====================================
// 16. AFFICHER LE SITE
// =====================================

app.get("/", (req, res) => {
  res.sendFile(
    path.join(__dirname, "index.html")
  );
});

// =====================================
// 17. DÉMARRAGE DU SERVEUR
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
