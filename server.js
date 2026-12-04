
const express = require("express");
const path = require("path");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));

// Connexion à PostgreSQL
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: false
});

// Création automatique de la table des produits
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

// Afficher tous les produits
app.get("/api/products", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM produits ORDER BY created_at DESC"
    );
    res.json(result.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Impossible de charger les produits." });
  }
});

// Ajouter un produit
app.post("/api/products", async (req, res) => {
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
        image_url || ""
      ]
    );

    res.status(201).json({
      message: "Produit enregistré avec succès.",
      produit: result.rows[0]
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Erreur lors de l'enregistrement." });
  }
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
