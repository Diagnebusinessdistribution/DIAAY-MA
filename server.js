
const express = require("express");
const path = require("path");
const { Pool } = require("pg");
const multer = require("multer");
const cloudinary = require("cloudinary").v2;
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: false
});

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const cloudinaryConfigure =
  process.env.CLOUDINARY_CLOUD_NAME &&
  process.env.CLOUDINARY_API_KEY &&
  process.env.CLOUDINARY_API_SECRET;

const stockage = multer.memoryStorage();

const upload = multer({
  storage: stockage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const types = ["image/jpeg", "image/png", "image/webp"];

    if (types.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(null, false);
      return cb(new Error("Format accepté : JPG, PNG ou WebP."));
    }
  }
});

function envoyerCloudinary(buffer) {
  return new Promise((resolve, reject) => {
    const flux = cloudinary.uploader.upload_stream(
      { folder: "diaay-ma/produits" },
      (error, result) => {
        if (error) return reject(error);
        resolve(result.secure_url);
      }
    );

    flux.end(buffer);
  });
}

// Vérification du jeton de connexion
function authentifier(req, res, next) {
  const entete = req.headers.authorization;

  if (!entete || !entete.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "Connexion nécessaire."
    });
  }

  if (!process.env.JWT_SECRET) {
    return res.status(503).json({
      error: "Configuration de sécurité manquante."
    });
  }

  const token = entete.split(" ")[1];

  try {
    req.utilisateur = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch (error) {
    return res.status(401).json({
      error: "Session expirée ou invalide. Reconnectez-vous."
    });
  }
}

// Préparer les tables de la base de données
async function initialiserBase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS utilisateurs (
      id SERIAL PRIMARY KEY,
      nom VARCHAR(150) NOT NULL,
      telephone VARCHAR(20) UNIQUE NOT NULL,
      mot_de_passe VARCHAR(255) NOT NULL,
      role VARCHAR(20) NOT NULL
        CHECK (role IN ('acheteur', 'vendeur')),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS produits (
      id SERIAL PRIMARY KEY,
      nom VARCHAR(200) NOT NULL,
      description TEXT,
      prix NUMERIC(12, 2) NOT NULL,
      categorie VARCHAR(150) NOT NULL,
      telephone_vendeur VARCHAR(30) NOT NULL,
      image_url TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS utilisateur_id
    INTEGER REFERENCES utilisateurs(id)
  `);

  console.log("Tables DIAAY-MA prêtes.");
}

// État du serveur
app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      service: "DIAAY-MA",
      status: "en ligne",
      database: "connecté",
      imageStorage: cloudinaryConfigure
        ? "configuré"
        : "non configuré",
      accounts: "activés",
      message: "Bienvenue sur la marketplace du Sénégal 🇸🇳"
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      service: "DIAAY-MA",
      status: "erreur",
      database: "déconnecté"
    });
  }
});

// INSCRIPTION
app.post("/api/auth/register", async (req, res) => {
  try {
    if (!process.env.JWT_SECRET) {
      return res.status(503).json({
        error: "La sécurité des comptes n'est pas configurée."
      });
    }

    const { nom, telephone, mot_de_passe, role } = req.body;

    if (!nom || !telephone || !mot_de_passe || !role) {
      return res.status(400).json({
        error: "Tous les champs sont obligatoires."
      });
    }

    let numero = String(telephone).replace(/[\s-]/g, "");

    if (/^221\d{9}$/.test(numero)) {
      numero = "+" + numero;
    } else if (/^\d{9}$/.test(numero)) {
      numero = "+221" + numero;
    }

    if (!/^\+221\d{9}$/.test(numero)) {
      return res.status(400).json({
        error: "Entre un numéro sénégalais valide."
      });
    }

    if (String(mot_de_passe).length < 8) {
      return res.status(400).json({
        error: "Le mot de passe doit contenir au moins 8 caractères."
      });
    }

    if (!["acheteur", "vendeur"].includes(role)) {
      return res.status(400).json({
        error: "Choisis Acheteur ou Vendeur."
      });
    }

    const motDePasseHash = await bcrypt.hash(mot_de_passe, 12);

    const resultat = await pool.query(
      `INSERT INTO utilisateurs
       (nom, telephone, mot_de_passe, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, nom, telephone, role, created_at`,
      [nom.trim(), numero, motDePasseHash, role]
    );

    const utilisateur = resultat.rows[0];

    const token = jwt.sign(
      {
        id: utilisateur.id,
        telephone: utilisateur.telephone,
        role: utilisateur.role
      },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.status(201).json({
      message: "Compte créé avec succès !",
      token,
      user: utilisateur
    });

  } catch (error) {
    console.error(error);

    if (error.code === "23505") {
      return res.status(409).json({
        error: "Ce numéro possède déjà un compte."
      });
    }

    res.status(500).json({
      error: "Impossible de créer le compte."
    });
  }
});

// CONNEXION
app.post("/api/auth/login", async (req, res) => {
  try {
    if (!process.env.JWT_SECRET) {
      return res.status(503).json({
        error: "La sécurité des comptes n'est pas configurée."
      });
    }

    const { telephone, mot_de_passe } = req.body;

    if (!telephone || !mot_de_passe) {
      return res.status(400).json({
        error: "Numéro et mot de passe obligatoires."
      });
    }

    let numero = String(telephone).replace(/[\s-]/g, "");

    if (/^221\d{9}$/.test(numero)) {
      numero = "+" + numero;
    } else if (/^\d{9}$/.test(numero)) {
      numero = "+221" + numero;
    }

    if (!/^\+221\d{9}$/.test(numero)) {
      return res.status(400).json({
        error: "Entre un numéro sénégalais valide."
      });
    }

    const resultat = await pool.query(
      "SELECT * FROM utilisateurs WHERE telephone = $1",
      [numero]
    );

    if (resultat.rows.length === 0) {
      return res.status(401).json({
        error: "Numéro ou mot de passe incorrect."
      });
    }

    const utilisateur = resultat.rows[0];

    const valide = await bcrypt.compare(
      mot_de_passe,
      utilisateur.mot_de_passe
    );

    if (!valide) {
      return res.status(401).json({
        error: "Numéro ou mot de passe incorrect."
      });
    }

    const token = jwt.sign(
      {
        id: utilisateur.id,
        telephone: utilisateur.telephone,
        role: utilisateur.role
      },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({
      message: "Connexion réussie !",
      token,
      user: {
        id: utilisateur.id,
        nom: utilisateur.nom,
        telephone: utilisateur.telephone,
        role: utilisateur.role
      }
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Impossible de se connecter."
    });
  }
});

// PROFIL DU COMPTE CONNECTÉ
app.get("/api/auth/me", authentifier, async (req, res) => {
  try {
    const resultat = await pool.query(
      `SELECT id, nom, telephone, role, created_at
       FROM utilisateurs WHERE id = $1`,
      [req.utilisateur.id]
    );

    if (resultat.rows.length === 0) {
      return res.status(404).json({
        error: "Compte introuvable."
      });
    }

    res.json({ user: resultat.rows[0] });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Impossible de charger le profil."
    });
  }
});

// CATÉGORIES
app.get("/api/categories", (req, res) => {
  res.json([
    "Téléphones et informatique",
    "Mode et chaussures",
    "Véhicules et motos",
    "Immobilier",
    "Maison et meubles",
    "Électroménager",
    "Beauté et santé",
    "Alimentation",
    "Agriculture",
    "Services",
    "Matériaux de construction",
    "Autres produits"
  ]);
});

// AFFICHER LES PRODUITS
app.get("/api/products", async (req, res) => {
  try {
    const resultat = await pool.query(
      "SELECT * FROM produits ORDER BY created_at DESC"
    );

    res.json(resultat.rows);

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Impossible de charger les produits."
    });
  }
});

// PUBLIER UN PRODUIT AVEC PHOTO
app.post(
  "/api/products",
  upload.single("photo"),
  async (req, res) => {
    try {
      const {
        nom,
        description,
        prix,
        categorie,
        telephone_vendeur,
        image_url
      } = req.body;

      if (
        !nom ||
        !categorie ||
        !telephone_vendeur ||
        prix === undefined ||
        !Number.isFinite(Number(prix)) ||
        Number(prix) <= 0
      ) {
        return res.status(400).json({
          error: "Nom, catégorie, téléphone et prix valide obligatoires."
        });
      }

      let photoUrl = image_url || "";

      if (req.file) {
        if (!cloudinaryConfigure) {
          return res.status(500).json({
            error: "Le stockage des photos n'est pas configuré."
          });
        }

        photoUrl = await envoyerCloudinary(req.file.buffer);
      }

      const resultat = await pool.query(
        `INSERT INTO produits
         (nom, description, prix, categorie,
          telephone_vendeur, image_url)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [
          nom,
          description || "",
          Number(prix),
          categorie,
          telephone_vendeur,
          photoUrl
        ]
      );

      res.status(201).json({
        message: "Produit enregistré avec succès.",
        produit: resultat.rows[0]
      });

    } catch (error) {
      console.error(error);
      res.status(500).json({
        error: error.message || "Erreur lors de l'enregistrement."
      });
    }
  }
);

// Gestion des erreurs
app.use((error, req, res, next) => {
  console.error(error);
  res.status(400).json({
    error: error.message || "Erreur lors de l'envoi de la photo."
  });
});

// Fichiers du site
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Démarrage
async function demarrer() {
  try {
    await initialiserBase();

    app.listen(PORT, "0.0.0.0", () => {
      console.log(`DIAAY-MA démarré sur le port ${PORT}`);
    });

  } catch (error) {
    console.error("Erreur de démarrage :", error);
    process.exit(1);
  }
}

demarrer();
