
const express = require("express");
const path = require("path");
const { Pool } = require("pg");
const multer = require("multer");
const cloudinary = require("cloudinary").v2;

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));

// Connexion PostgreSQL
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: false
});

// Configuration Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Vérifier la configuration Cloudinary
const cloudinaryConfigure =
  process.env.CLOUDINARY_CLOUD_NAME &&
  process.env.CLOUDINARY_API_KEY &&
  process.env.CLOUDINARY_API_SECRET;

// Préparation des photos
const stockage = multer.memoryStorage();

const upload = multer({
  storage: stockage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const types = ["image/jpeg", "image/png", "image/webp"];

    if (types.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Format accepté : JPG, PNG ou WebP."));
    }
  }
});

// Envoyer une photo vers Cloudinary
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

// Création de la table
async function initialiserBase() {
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

  console.log("Table produits prête.");
}

// Fichiers du site
app.use(express.static(__dirname));

// Vérification du serveur et de la base
app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      service: "DIAAY-MA",
      status: "online",
      database: "connected",
      imageStorage: cloudinaryConfigure
        ? "configured"
        : "not_configured",
      message: "Bienvenue sur la marketplace du Sénégal 🇸🇳"
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      service: "DIAAY-MA",
      status: "error",
      database: "disconnected"
    });
  }
});

// Catégories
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

// Afficher les produits
app.get("/api/products", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM produits ORDER BY created_at DESC"
    );

    res.json(result.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Impossible de charger les produits."
    });
  }
});

// Ajouter un produit avec photo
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

      const result = await pool.query(
        `INSERT INTO produits
        (nom, description, prix, categorie, telephone_vendeur, image_url)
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
        produit: result.rows[0]
      });

    } catch (error) {
      console.error(error);
      res.status(500).json({
        error: error.message || "Erreur lors de l'enregistrement."
      });
    }
  }
);

// Gestion des erreurs de photo
app.use((error, req, res, next) => {
  console.error(error);
  res.status(400).json({
    error: error.message || "Erreur lors de l'envoi de la photo."
  });
});

// Page d'accueil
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
