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
// CONFIGURATION
// =====================================

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : false
});

const JWT_SECRET = process.env.JWT_SECRET || "diaay-ma-secret-a-remplacer";

const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME;
const CLOUDINARY_UPLOAD_PRESET =
  process.env.CLOUDINARY_UPLOAD_PRESET || "diaay_ma_images";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024
  }
});

// =====================================
// OUTILS
// =====================================

function nombreValide(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function textePropre(value, max = 500) {
  return String(value || "").trim().slice(0, max);
}

function montantValide(value) {
  if (
    value === undefined ||
    value === null ||
    String(value).trim() === ""
  ) {
    return null;
  }

  const n = Number(value);

  return Number.isFinite(n) &&
    n >= 0 &&
    n <= 1000000000
    ? n
    : null;
}

const ZONES_LIVRAISON = {
  dakar: "Dakar",
  banlieue: "Banlieue de Dakar",
  regions: "Autres régions du Sénégal"
};

function reponseErreur(res, message, status = 400) {
  return res.status(status).json({
    success: false,
    message
  });
}

// =====================================
// BASE DE DONNÉES
// =====================================

async function initialiserBaseDeDonnees() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS utilisateurs (
      id SERIAL PRIMARY KEY,
      nom VARCHAR(150) NOT NULL,
      telephone VARCHAR(30) UNIQUE NOT NULL,
      email VARCHAR(255),
      mot_de_passe TEXT NOT NULL,
      role VARCHAR(30) DEFAULT 'utilisateur',
      date_creation TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS produits (
      id SERIAL PRIMARY KEY,
      utilisateur_id INTEGER REFERENCES utilisateurs(id)
        ON DELETE SET NULL,
      titre VARCHAR(255) NOT NULL,
      description TEXT,
      prix NUMERIC(12,2) NOT NULL DEFAULT 0,
      categorie VARCHAR(100),
      ville VARCHAR(150),
      telephone VARCHAR(30),
      image TEXT,
      statut VARCHAR(30) DEFAULT 'actif',
      date_creation TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS favoris (
      id SERIAL PRIMARY KEY,
      utilisateur_id INTEGER REFERENCES utilisateurs(id)
        ON DELETE CASCADE,
      produit_id INTEGER REFERENCES produits(id)
        ON DELETE CASCADE,
      date_creation TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(utilisateur_id, produit_id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      expediteur_id INTEGER REFERENCES utilisateurs(id)
        ON DELETE SET NULL,
      destinataire_id INTEGER REFERENCES utilisateurs(id)
        ON DELETE SET NULL,
      produit_id INTEGER REFERENCES produits(id)
        ON DELETE SET NULL,
      message TEXT NOT NULL,
      date_creation TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS signalements (
      id SERIAL PRIMARY KEY,
      utilisateur_id INTEGER REFERENCES utilisateurs(id)
        ON DELETE SET NULL,
      produit_id INTEGER REFERENCES produits(id)
        ON DELETE SET NULL,
      motif VARCHAR(150),
      details TEXT,
      statut VARCHAR(30) DEFAULT 'en_attente',
      date_creation TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS inscriptions_en_attente (
      id SERIAL PRIMARY KEY,
      nom VARCHAR(150) NOT NULL,
      telephone VARCHAR(30) NOT NULL,
      email VARCHAR(255),
      mot_de_passe TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      tentatives INTEGER DEFAULT 0,
      date_expiration TIMESTAMP NOT NULL,
      date_creation TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Frais de livraison : migration additive, sans supprimer les données.

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS frais_livraison_dakar
    NUMERIC(12,2) NOT NULL DEFAULT 0
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS frais_livraison_banlieue
    NUMERIC(12,2) NOT NULL DEFAULT 0
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS frais_livraison_regions
    NUMERIC(12,2) NOT NULL DEFAULT 0
  `);

  // Commandes avec paiement à la livraison.

  await pool.query(`
    CREATE TABLE IF NOT EXISTS commandes (
      id SERIAL PRIMARY KEY,
      acheteur_id INTEGER REFERENCES utilisateurs(id)
        ON DELETE SET NULL,
      vendeur_id INTEGER REFERENCES utilisateurs(id)
        ON DELETE SET NULL,
      produit_id INTEGER REFERENCES produits(id)
        ON DELETE SET NULL,
      produit_titre VARCHAR(255) NOT NULL,
      prix_unitaire NUMERIC(12,2) NOT NULL,
      quantite INTEGER NOT NULL DEFAULT 1,
      zone_livraison VARCHAR(30) NOT NULL,
      adresse_livraison TEXT NOT NULL,
      frais_livraison NUMERIC(12,2) NOT NULL DEFAULT 0,
      total NUMERIC(12,2) NOT NULL,
      telephone_acheteur VARCHAR(30),
      telephone_vendeur VARCHAR(30),
      mode_paiement VARCHAR(50) DEFAULT 'paiement_a_la_livraison',
      statut VARCHAR(30) DEFAULT 'en_attente',
      date_creation TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      date_modification TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_commandes_acheteur
    ON commandes(acheteur_id)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_commandes_vendeur
    ON commandes(vendeur_id)
  `);

  console.log("Base de données DIAAY-MA initialisée.");
}

// =====================================
// AUTHENTIFICATION
// =====================================

function creerToken(utilisateur) {
  return jwt.sign(
    {
      id: utilisateur.id,
      telephone: utilisateur.telephone,
      role: utilisateur.role
    },
    JWT_SECRET,
    { expiresIn: "30d" }
  );
}

async function authentification(req, res, next) {
  try {
    const entete = req.headers.authorization || "";

    if (!entete.startsWith("Bearer ")) {
      return reponseErreur(
        res,
        "Connexion nécessaire pour effectuer cette action.",
        401
      );
    }

    const token = entete.substring(7);
    const decoded = jwt.verify(token, JWT_SECRET);

    const resultat = await pool.query(
      `SELECT id, nom, telephone, email, role
       FROM utilisateurs
       WHERE id = $1`,
      [decoded.id]
    );

    if (resultat.rows.length === 0) {
      return reponseErreur(res, "Utilisateur introuvable.", 401);
    }

    req.utilisateur = resultat.rows[0];
    next();
  } catch (error) {
    return reponseErreur(
      res,
      "Session invalide. Veuillez vous reconnecter.",
      401
    );
  }
}

function adminSeulement(req, res, next) {
  if (
    !req.utilisateur ||
    !["admin", "administrateur"].includes(req.utilisateur.role)
  ) {
    return reponseErreur(res, "Accès réservé à l'administration.", 403);
  }

  next();
}

function acheteurSeulement(req, res, next) {
  if (!req.utilisateur) {
    return reponseErreur(res, "Connexion nécessaire.", 401);
  }

  next();
}

// =====================================
// INSCRIPTION
// =====================================

app.post("/api/register", async (req, res) => {
  try {
    const nom = textePropre(req.body.nom, 150);
    const telephone = textePropre(req.body.telephone, 30);
    const email = textePropre(req.body.email, 255);
    const motDePasse = String(req.body.mot_de_passe || "");

    if (!nom || !telephone || motDePasse.length < 6) {
      return reponseErreur(
        res,
        "Veuillez renseigner votre nom, votre téléphone et un mot de passe d'au moins 6 caractères."
      );
    }

    const existant = await pool.query(
      `SELECT id FROM utilisateurs WHERE telephone = $1`,
      [telephone]
    );

    if (existant.rows.length > 0) {
      return reponseErreur(
        res,
        "Ce numéro de téléphone est déjà utilisé."
      );
    }

    const hash = await bcrypt.hash(motDePasse, 10);

    const code = String(
      crypto.randomInt(100000, 999999)
    );

    const codeHash = await bcrypt.hash(code, 10);

    await pool.query(
      `DELETE FROM inscriptions_en_attente
       WHERE telephone = $1`,
      [telephone]
    );

    await pool.query(
      `INSERT INTO inscriptions_en_attente
       (nom, telephone, email, mot_de_passe, code_hash, date_expiration)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '10 minutes')`,
      [nom, telephone, email || null, hash, codeHash]
    );

    // Code de démonstration : aucun SMS réel n'est envoyé ici.
    console.log("Code de vérification DIAAY-MA :", code);

    res.json({
      success: true,
      message: "Inscription commencée. Vérifiez le code de démonstration.",
      code_demo: code
    });
  } catch (error) {
    console.error("Erreur inscription :", error);
    reponseErreur(res, "Impossible de commencer l'inscription.", 500);
  }
});

// =====================================
// VÉRIFICATION DE L'INSCRIPTION
// =====================================

app.post("/api/register/verify", async (req, res) => {
  try {
    const telephone = textePropre(req.body.telephone, 30);
    const code = textePropre(req.body.code, 10);

    if (!telephone || !code) {
      return reponseErreur(
        res,
        "Veuillez saisir votre numéro et le code de vérification."
      );
    }

    const resultat = await pool.query(
      `SELECT *
       FROM inscriptions_en_attente
       WHERE telephone = $1
       ORDER BY id DESC
       LIMIT 1`,
      [telephone]
    );

    if (resultat.rows.length === 0) {
      return reponseErreur(
        res,
        "Aucune inscription en attente pour ce numéro."
      );
    }

    const inscription = resultat.rows[0];

    if (new Date(inscription.date_expiration) < new Date()) {
      await pool.query(
        `DELETE FROM inscriptions_en_attente WHERE id = $1`,
        [inscription.id]
      );

      return reponseErreur(
        res,
        "Le code a expiré. Recommencez votre inscription."
      );
    }

    const codeValide = await bcrypt.compare(
      code,
      inscription.code_hash
    );

    if (!codeValide) {
