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

pool.on("error", error => {
  console.error("Erreur PostgreSQL :", error.message);
});

// =====================================
// 2. CLOUDINARY
// =====================================

const CLOUDINARY_PRESET = "diaay_ma_images";

const imageStorageConfigured = Boolean(
  process.env.CLOUDINARY_CLOUD_NAME
);

// =====================================
// 3. PHOTOS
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

function montantValide(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1000000000 ? n : null;
}

const ZONES_LIVRAISON = {
  dakar: "Dakar",
  banlieue: "Banlieue de Dakar",
  regions: "Autres régions du Sénégal"
};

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

  // Frais de livraison par zone (migration additive, sans suppression de données)
  await pool.query(`ALTER TABLE produits ADD COLUMN IF NOT EXISTS frais_livraison_dakar NUMERIC NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE produits ADD COLUMN IF NOT EXISTS frais_livraison_banlieue NUMERIC NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE produits ADD COLUMN IF NOT EXISTS frais_livraison_regions NUMERIC NOT NULL DEFAULT 0`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS commandes (
      id SERIAL PRIMARY KEY,
      produit_id INTEGER REFERENCES produits(id) ON DELETE SET NULL,
      vendeur_id INTEGER REFERENCES utilisateurs(id) ON DELETE SET NULL,
      acheteur_id INTEGER REFERENCES utilisateurs(id) ON DELETE SET NULL,
      produit_nom VARCHAR(120) NOT NULL,
      prix_unitaire NUMERIC NOT NULL,
      quantite INTEGER NOT NULL DEFAULT 1 CHECK (quantite > 0),
      frais_livraison NUMERIC NOT NULL,
      zone_livraison VARCHAR(40) NOT NULL CHECK (zone_livraison IN ('dakar','banlieue','regions')),
      adresse_livraison TEXT NOT NULL,
      acheteur_nom VARCHAR(100) NOT NULL,
      acheteur_telephone VARCHAR(30) NOT NULL,
      vendeur_telephone VARCHAR(30),
      total NUMERIC NOT NULL,
      mode_paiement VARCHAR(40) NOT NULL DEFAULT 'paiement_a_la_livraison',
      statut VARCHAR(20) NOT NULL DEFAULT 'en_attente' CHECK (statut IN ('en_attente','confirmee','livree','annulee')),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_commandes_acheteur ON commandes(acheteur_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_commandes_vendeur ON commandes(vendeur_id, created_at DESC)`);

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

  // =====================================
  // MESSAGERIE : CONVERSATIONS
  // =====================================

  await pool.query(`
    CREATE TABLE IF NOT EXISTS conversations (
      id SERIAL PRIMARY KEY,
      produit_id INTEGER REFERENCES produits(id)
        ON DELETE SET NULL,
      acheteur_id INTEGER NOT NULL
        REFERENCES utilisateurs(id) ON DELETE CASCADE,
      vendeur_id INTEGER NOT NULL
        REFERENCES utilisateurs(id) ON DELETE CASCADE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (produit_id, acheteur_id),
      CHECK (acheteur_id <> vendeur_id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      conversation_id INTEGER NOT NULL
        REFERENCES conversations(id) ON DELETE CASCADE,
      expediteur_id INTEGER NOT NULL
        REFERENCES utilisateurs(id) ON DELETE CASCADE,
      contenu TEXT NOT NULL,
      lu_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Index
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_produits_created_at
    ON produits(created_at DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_produits_utilisateur
    ON produits(utilisateur_id)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_produits_telephone_vendeur
    ON produits(telephone_vendeur)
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

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_messages_conversation
    ON messages(conversation_id, created_at)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_messages_non_lus
    ON messages(conversation_id, lu_at)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_conversations_acheteur
    ON conversations(acheteur_id, updated_at DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_conversations_vendeur
    ON conversations(vendeur_id, updated_at DESC)
  `);

  console.log("Base de données DIAAY-MA initialisée.");
}

// =====================================
// 6. AUTHENTIFICATION
// =====================================

function creerToken(utilisateur) {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET manque dans Render.");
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

    if (!process.env.JWT_SECRET) {
      return res.status(500).json({
        error: "Configuration de sécurité manquante."
      });
    }

    const token = authorization.slice(7);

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

function acheteurSeulement(req, res, next) {
  if (!req.utilisateur || req.utilisateur.role !== "acheteur") {
    return res.status(403).json({ error: "Seuls les acheteurs peuvent passer une commande." });
  }
  next();
}

// =====================================
// 7. ADMINISTRATEUR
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

  next();
}
