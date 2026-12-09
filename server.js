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
// =====================================
// 8. INSCRIPTION : ÉTAPE 1
// =====================================

app.post("/api/auth/register/start", async (req, res) => {
  try {
    const nom = textePropre(req.body.nom);
    const telephone = textePropre(req.body.telephone);
    const motDePasse = String(req.body.mot_de_passe || "");
    const role = req.body.role;

    if (!nom || !telephone || !motDePasse || !role) {
      return res.status(400).json({
        error: "Tous les champs sont obligatoires."
      });
    }

    if (nom.length > 100) {
      return res.status(400).json({
        error: "Le nom est trop long."
      });
    }

    if (telephone.length < 6 || telephone.length > 30) {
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

    const compte = await pool.query(
      `SELECT id FROM utilisateurs WHERE telephone = $1`,
      [telephone]
    );

    if (compte.rows.length > 0) {
      return res.status(409).json({
        error: "Ce numéro possède déjà un compte."
      });
    }

    const demandeRecente = await pool.query(
      `SELECT telephone
       FROM inscriptions_en_attente
       WHERE telephone = $1
       AND created_at > NOW() - INTERVAL '30 seconds'`,
      [telephone]
    );

    if (demandeRecente.rows.length > 0) {
      return res.status(429).json({
        error: "Patiente 30 secondes avant de demander un nouveau code."
      });
    }

    const code = String(
      crypto.randomInt(100000, 1000000)
    );

    const codeHash = await bcrypt.hash(code, 10);

    const motDePasseHash = await bcrypt.hash(
      motDePasse,
      12
    );

    await pool.query(
      `INSERT INTO inscriptions_en_attente
       (telephone, nom, mot_de_passe, role, code_hash,
        tentatives, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, 0,
        NOW() + INTERVAL '5 minutes', NOW())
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
        telephone,
        nom,
        motDePasseHash,
        role,
        codeHash
      ]
    );

    return res.json({
      message: "Code de démonstration généré.",
      demo_code: code,
      expires_in_seconds: 300,
      demo_notice:
        "Mode démonstration : aucun SMS envoyé. Ce code ne prouve pas la propriété du numéro."
    });

  } catch (error) {
    console.error("Erreur inscription :", error.message);

    return res.status(500).json({
      error: "Impossible de commencer l'inscription."
    });
  }
});

// =====================================
// 9. INSCRIPTION : ÉTAPE 2
// =====================================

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
        error: "Aucune inscription en attente. Recommence."
      });
    }

    const inscription = demande.rows[0];

    if (new Date(inscription.expires_at).getTime() <= Date.now()) {
      await client.query(
        `DELETE FROM inscriptions_en_attente WHERE telephone = $1`,
        [telephone]
      );

      await client.query("COMMIT");
      transactionOuverte = false;

      return res.status(410).json({
        error: "Le code a expiré. Demande un nouveau code."
      });
    }

    if (Number(inscription.tentatives) >= 5) {
      await client.query(
        `DELETE FROM inscriptions_en_attente WHERE telephone = $1`,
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
      const tentatives = Number(inscription.tentatives) + 1;

      if (tentatives >= 5) {
        await client.query(
          `DELETE FROM inscriptions_en_attente WHERE telephone = $1`,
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
        [tentatives, telephone]
      );

      await client.query("COMMIT");
      transactionOuverte = false;

      return res.status(400).json({
        error: "Code incorrect.",
        tentatives_restantes: 5 - tentatives
      });
    }

    const compteExistant = await client.query(
      `SELECT id FROM utilisateurs WHERE telephone = $1`,
      [telephone]
    );

    if (compteExistant.rows.length > 0) {
      await client.query(
        `DELETE FROM inscriptions_en_attente WHERE telephone = $1`,
        [telephone]
      );

      await client.query("COMMIT");
      transactionOuverte = false;

      return res.status(409).json({
        error: "Ce numéro possède déjà un compte."
      });
    }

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

    await client.query(
      `DELETE FROM inscriptions_en_attente WHERE telephone = $1`,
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

    console.error("Erreur vérification inscription :", error.message);

    if (error.code === "23505") {
      return res.status(409).json({
        error: "Ce numéro possède déjà un compte."
      });
    }

    return res.status(500).json({
      error: "Impossible de vérifier le code ou de créer le compte."
    });

  } finally {
    client.release();
  }
});

app.post("/api/auth/register", (req, res) => {
  return res.status(410).json({
    error: "L'inscription directe est désactivée. Utilise la vérification en deux étapes."
  });
});

// =====================================
// 10. CONNEXION
// =====================================

app.post("/api/auth/login", async (req, res) => {
  try {
    const telephone = textePropre(req.body.telephone);
    const motDePasse = String(req.body.mot_de_passe || "");

    if (!telephone || !motDePasse) {
      return res.status(400).json({
        error: "Téléphone et mot de passe obligatoires."
      });
    }

    const result = await pool.query(
      `SELECT id, nom, telephone, mot_de_passe, role
       FROM utilisateurs
       WHERE telephone = $1`,
      [telephone]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        error: "Téléphone ou mot de passe incorrect."
      });
    }

    const utilisateur = result.rows[0];

    const valide = await bcrypt.compare(
      motDePasse,
      utilisateur.mot_de_passe
    );

    if (!valide) {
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

    return res.json({
      message: "Connexion réussie.",
      token: creerToken(user),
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
// 11. COMPTE CONNECTÉ
// =====================================

app.get("/api/auth/me", authentifier, (req, res) => {
  res.json({
    user: req.utilisateur
  });
});

// =====================================
// 12. SANTÉ DU SERVEUR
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
    messaging: "activée",
    orders: "activées",
    delivery: "paiement à la livraison",
    administration: process.env.ADMIN_TELEPHONE
      ? "configurée"
      : "non configurée",
    message: "Bienvenue sur la marketplace du Sénégal 🇸🇳"
  });
});

// =====================================
// 13. CATÉGORIES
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

    res.json(result.rows.map(row => row.categorie));

  } catch (error) {
    console.error("Erreur catégories :", error.message);

    res.status(500).json({
      error: "Impossible de charger les catégories."
    });
  }
});

// =====================================
// 14. LISTE DES ANNONCES
// =====================================

app.get("/api/products", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
        id, nom, description, prix, categorie,
        telephone_vendeur, image_url, image_urls,
        utilisateur_id, frais_livraison_dakar,
        frais_livraison_banlieue, frais_livraison_regions, created_at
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
