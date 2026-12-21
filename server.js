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

// CORS : autorise le site web et l'application Android Capacitor.
const originesAutorisees = new Set([
  "https://gabediage.site",
  "https://www.gabediage.site",
  "capacitor://localhost",
  "https://localhost",
  "http://localhost",
  "http://localhost:8100",
  "http://localhost:5173"
]);

String(process.env.FRONTEND_ORIGINS || "")
  .split(",")
  .map(origin => origin.trim())
  .filter(Boolean)
  .forEach(origin => originesAutorisees.add(origin));

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && originesAutorisees.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  return next();
});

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
  console.error("Erreur PostgreSQL inattendue :", error.message);
});

// =====================================
// 2. CLOUDINARY
// =====================================

const CLOUDINARY_PRESET = "diaay_ma_images";
const imageStorageConfigured = Boolean(process.env.CLOUDINARY_CLOUD_NAME);

// =====================================
// 3. PHOTOS : 3 MAXIMUM, 5 MO CHACUNE
// =====================================

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 3 },
  fileFilter: (req, file, callback) => {
    const allowed = ["image/jpeg", "image/png", "image/webp"];
    if (!allowed.includes(file.mimetype)) {
      return callback(new Error("Format accepté : JPG, PNG ou WebP."));
    }
    callback(null, true);
  }
});

// =====================================
// 4. OUTILS
// =====================================

function nombreValide(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function textePropre(value) {
  return String(value || "").trim();
}

// Enregistre une notification sans interrompre l'action principale si la
// notification échoue. Les notifications push Android seront ajoutées
// séparément après la configuration Firebase du projet.
async function creerNotification(utilisateurId, type, titre, contenu, lien = "#account") {
  const id = nombreValide(utilisateurId);
  if (!id) return null;
  try {
    const result = await pool.query(
      `INSERT INTO notifications (utilisateur_id, type, titre, contenu, lien)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, utilisateur_id, type, titre, contenu, lien, lu_at, created_at`,
      [id, String(type || "info").slice(0, 40), String(titre || "Notification").slice(0, 180), String(contenu || ""), String(lien || "#account").slice(0, 300)]
    );
    return result.rows[0];
  } catch (error) {
    console.error("Erreur création notification :", error.message);
    return null;
  }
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
      role VARCHAR(20) NOT NULL CHECK (role IN ('acheteur', 'vendeur')),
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
      utilisateur_id INTEGER REFERENCES utilisateurs(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`ALTER TABLE produits ADD COLUMN IF NOT EXISTS description TEXT`);
  await pool.query(`ALTER TABLE produits ADD COLUMN IF NOT EXISTS categorie VARCHAR(100)`);
  await pool.query(`ALTER TABLE produits ADD COLUMN IF NOT EXISTS telephone_vendeur VARCHAR(30)`);
  await pool.query(`ALTER TABLE produits ADD COLUMN IF NOT EXISTS image_url TEXT`);
  await pool.query(`ALTER TABLE produits ADD COLUMN IF NOT EXISTS image_urls TEXT[] DEFAULT '{}'`);
  await pool.query(`
    ALTER TABLE produits ADD COLUMN IF NOT EXISTS utilisateur_id
    INTEGER REFERENCES utilisateurs(id) ON DELETE SET NULL
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS signalements (
      id SERIAL PRIMARY KEY,
      produit_id INTEGER NOT NULL REFERENCES produits(id) ON DELETE CASCADE,
      utilisateur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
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
      utilisateur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      produit_id INTEGER NOT NULL REFERENCES produits(id) ON DELETE CASCADE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (utilisateur_id, produit_id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS inscriptions_en_attente (
      telephone VARCHAR(30) PRIMARY KEY,
      nom VARCHAR(100) NOT NULL,
      mot_de_passe TEXT NOT NULL,
      role VARCHAR(20) NOT NULL CHECK (role IN ('acheteur', 'vendeur')),
      code_hash TEXT NOT NULL,
      tentatives INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS conversations (
      id SERIAL PRIMARY KEY,
      produit_id INTEGER REFERENCES produits(id) ON DELETE SET NULL,
      acheteur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      vendeur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (produit_id, acheteur_id),
      CHECK (acheteur_id <> vendeur_id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      expediteur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      contenu TEXT NOT NULL,
      lu_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CHECK (LENGTH(BTRIM(contenu)) BETWEEN 1 AND 3000)
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_messages_conversation
    ON messages(conversation_id, created_at, id)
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

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_produits_created_at ON produits(created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_produits_utilisateur ON produits(utilisateur_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_produits_telephone_vendeur ON produits(telephone_vendeur)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_signalements_created_at ON signalements(created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_signalements_statut ON signalements(statut)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_inscriptions_expires ON inscriptions_en_attente(expires_at)`);

  // Les tarifs sont conservés dans la table existante tarifs_livraison
  // (une ligne par vendeur et par zone). Aucune nouvelle table n'est créée.

  // Commandes et avis clients.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS commandes (
      id SERIAL PRIMARY KEY,
      produit_id INTEGER REFERENCES produits(id) ON DELETE SET NULL,
      produit_nom VARCHAR(120) NOT NULL,
      prix_produit NUMERIC(14, 0) NOT NULL CHECK (prix_produit > 0),
      acheteur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      vendeur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      nom_acheteur VARCHAR(100) NOT NULL,
      telephone_acheteur VARCHAR(30) NOT NULL,
      zone_livraison VARCHAR(20) NOT NULL
        CHECK (zone_livraison IN ('dakar', 'banlieue', 'regions')),
      adresse_livraison TEXT NOT NULL,
      frais_livraison NUMERIC(14, 0) NOT NULL DEFAULT 0 CHECK (frais_livraison >= 0),
      montant_total NUMERIC(14, 0) NOT NULL CHECK (montant_total > 0),
      statut VARCHAR(20) NOT NULL DEFAULT 'en_attente'
        CHECK (statut IN ('en_attente', 'confirmee', 'livree', 'annulee')),
      avis_note INTEGER CHECK (avis_note BETWEEN 1 AND 5),
      avis_commentaire VARCHAR(1000) DEFAULT '',
      avis_created_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CHECK (acheteur_id <> vendeur_id)
    )
  `);

  // Migration indispensable pour les bases déjà créées avant l'ajout des avis.
  await pool.query(`ALTER TABLE commandes ADD COLUMN IF NOT EXISTS avis_note INTEGER`);
  await pool.query(`ALTER TABLE commandes ADD COLUMN IF NOT EXISTS avis_commentaire VARCHAR(1000) DEFAULT ''`);
  await pool.query(`ALTER TABLE commandes ADD COLUMN IF NOT EXISTS avis_created_at TIMESTAMP NULL`);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_commandes_acheteur ON commandes(acheteur_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_commandes_vendeur ON commandes(vendeur_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_commandes_statut ON commandes(statut)`);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_commandes_avis_publics
    ON commandes(vendeur_id, statut, avis_created_at DESC)
  `);

  // Notifications visibles dans la cloche de l'application.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id SERIAL PRIMARY KEY,
      utilisateur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      type VARCHAR(40) NOT NULL DEFAULT 'info',
      titre VARCHAR(180) NOT NULL,
      contenu TEXT NOT NULL DEFAULT '',
      lien VARCHAR(300) NOT NULL DEFAULT '#account',
      lu_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_notifications_utilisateur_date
    ON notifications(utilisateur_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_notifications_non_lues
    ON notifications(utilisateur_id, lu_at)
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
  return jwt.sign({ id: utilisateur.id }, process.env.JWT_SECRET, { expiresIn: "7d" });
}

async function authentifier(req, res, next) {
  try {
    const authorization = req.headers.authorization || "";
    if (!authorization.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Connexion nécessaire pour effectuer cette action." });
    }
    if (!process.env.JWT_SECRET) {
      return res.status(500).json({ error: "Configuration de sécurité manquante." });
    }

    const decoded = jwt.verify(authorization.slice(7), process.env.JWT_SECRET);
    const result = await pool.query(
      `SELECT id, nom, telephone, role FROM utilisateurs WHERE id = $1`,
      [decoded.id]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: "Compte introuvable. Reconnecte-toi." });
    }
    req.utilisateur = result.rows[0];
    return next();
  } catch (error) {
    return res.status(401).json({ error: "Session invalide ou expirée. Reconnecte-toi." });
  }
}

function vendeurSeulement(req, res, next) {
  // Compatibilité avec les anciennes routes : aucun rôle n'est imposé.
  // Chaque action est autorisée uniquement sur les annonces, commandes,
  // avis ou tarifs appartenant au compte authentifié.
  if (!req.utilisateur) {
    return res.status(401).json({ error: "Connexion nécessaire." });
  }
  return next();
}

// =====================================
// 7. SÉCURITÉ ADMINISTRATEUR
// =====================================

function administrateurSeulement(req, res, next) {
  const telephoneAdmin = textePropre(process.env.ADMIN_TELEPHONE);
  if (!telephoneAdmin) {
    return res.status(503).json({ error: "Administration non configurée dans Render." });
  }
  if (!req.utilisateur || textePropre(req.utilisateur.telephone) !== telephoneAdmin) {
    return res.status(403).json({ error: "Accès réservé à l'administrateur." });
  }
  return next();
}

// =====================================
// 8. INSCRIPTION EN DEUX ÉTAPES
// =====================================

app.post("/api/auth/register/start", async (req, res) => {
  try {
    const { nom, telephone, mot_de_passe } = req.body;
    const role = "acheteur";
    const nomPropre = textePropre(nom);
    const telephonePropre = textePropre(telephone);
    const motDePasse = String(mot_de_passe || "");

    if (!nomPropre || !telephonePropre || !motDePasse) {
      return res.status(400).json({ error: "Tous les champs sont obligatoires." });
    }
    if (nomPropre.length > 100) {
      return res.status(400).json({ error: "Le nom est trop long." });
    }
    if (telephonePropre.length < 6 || telephonePropre.length > 30) {
      return res.status(400).json({ error: "Le numéro de téléphone est invalide." });
    }
    if (motDePasse.length < 8) {
      return res.status(400).json({ error: "Le mot de passe doit contenir au moins 8 caractères." });
    }
    if (!["acheteur", "vendeur"].includes(role)) {
      return res.status(400).json({ error: "Type de compte invalide." });
    }

    const compteExistant = await pool.query(
      `SELECT id FROM utilisateurs WHERE telephone = $1`,
      [telephonePropre]
    );
    if (compteExistant.rows.length > 0) {
      return res.status(409).json({ error: "Ce numéro de téléphone possède déjà un compte." });
    }

    const demandeRecente = await pool.query(
      `SELECT telephone FROM inscriptions_en_attente
       WHERE telephone = $1 AND created_at > NOW() - INTERVAL '30 seconds'`,
      [telephonePropre]
    );
    if (demandeRecente.rows.length > 0) {
      return res.status(429).json({ error: "Patiente 30 secondes avant de demander un nouveau code." });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = await bcrypt.hash(code, 10);
    const motDePasseHash = await bcrypt.hash(motDePasse, 12);

    await pool.query(
      `INSERT INTO inscriptions_en_attente
       (telephone, nom, mot_de_passe, role, code_hash, tentatives, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, 0, NOW() + INTERVAL '5 minutes', NOW())
       ON CONFLICT (telephone) DO UPDATE SET
         nom = EXCLUDED.nom,
         mot_de_passe = EXCLUDED.mot_de_passe,
         role = EXCLUDED.role,
         code_hash = EXCLUDED.code_hash,
         tentatives = 0,
         expires_at = EXCLUDED.expires_at,
         created_at = NOW()`,
      [telephonePropre, nomPropre, motDePasseHash, role, codeHash]
    );

    return res.status(200).json({
      message: "Code de démonstration généré.",
      demo_code: code,
      expires_in_seconds: 300,
      demo_notice: "Mode démonstration : aucun SMS envoyé. Ce code ne prouve pas la propriété du numéro de téléphone."
    });
  } catch (error) {
    console.error("Erreur début inscription :", error.message);
    return res.status(500).json({ error: "Impossible de commencer l'inscription." });
  }
});

app.post("/api/auth/register/verify", async (req, res) => {
  const client = await pool.connect();
  let transactionOuverte = false;

  try {
    const telephone = textePropre(req.body.telephone);
    const code = textePropre(req.body.code);

    if (!telephone || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: "Saisis un numéro et un code valide de 6 chiffres." });
    }

    await client.query("BEGIN");
    transactionOuverte = true;

    const demande = await client.query(
      `SELECT * FROM inscriptions_en_attente WHERE telephone = $1 FOR UPDATE`,
      [telephone]
    );

    if (demande.rows.length === 0) {
      await client.query("COMMIT");
      transactionOuverte = false;
      return res.status(404).json({ error: "Aucune inscription en attente. Recommence l'inscription." });
    }

    const inscription = demande.rows[0];

    if (new Date(inscription.expires_at).getTime() <= Date.now()) {
      await client.query(`DELETE FROM inscriptions_en_attente WHERE telephone = $1`, [telephone]);
      await client.query("COMMIT");
      transactionOuverte = false;
      return res.status(410).json({ error: "Le code a expiré. Demande un nouveau code." });
    }

    if (Number(inscription.tentatives) >= 5) {
      await client.query(`DELETE FROM inscriptions_en_attente WHERE telephone = $1`, [telephone]);
      await client.query("COMMIT");
      transactionOuverte = false;
      return res.status(429).json({ error: "Trop de tentatives. Recommence l'inscription." });
    }

    const codeValide = await bcrypt.compare(code, inscription.code_hash);
    if (!codeValide) {
      const nouvellesTentatives = Number(inscription.tentatives) + 1;
      if (nouvellesTentatives >= 5) {
        await client.query(`DELETE FROM inscriptions_en_attente WHERE telephone = $1`, [telephone]);
        await client.query("COMMIT");
        transactionOuverte = false;
        return res.status(429).json({ error: "5 tentatives incorrectes. Recommence l'inscription." });
      }

      await client.query(
        `UPDATE inscriptions_en_attente SET tentatives = $1 WHERE telephone = $2`,
        [nouvellesTentatives, telephone]
      );
      await client.query("COMMIT");
      transactionOuverte = false;
      return res.status(400).json({
        error: "Code incorrect.",
        tentatives_restantes: 5 - nouvellesTentatives
      });
    }

    const compteExistant = await client.query(
      `SELECT id FROM utilisateurs WHERE telephone = $1`,
      [telephone]
    );
    if (compteExistant.rows.length > 0) {
      await client.query(`DELETE FROM inscriptions_en_attente WHERE telephone = $1`, [telephone]);
      await client.query("COMMIT");
      transactionOuverte = false;
      return res.status(409).json({ error: "Ce numéro possède déjà un compte." });
    }

    const resultat = await client.query(
      `INSERT INTO utilisateurs (nom, telephone, mot_de_passe, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, nom, telephone, role`,
      [inscription.nom, inscription.telephone, inscription.mot_de_passe, inscription.role]
    );

    const utilisateur = resultat.rows[0];
    await client.query(`DELETE FROM inscriptions_en_attente WHERE telephone = $1`, [telephone]);
    await client.query("COMMIT");
    transactionOuverte = false;

    return res.status(201).json({
      message: "Compte créé avec succès.",
      token: creerToken(utilisateur),
      user: utilisateur
    });
  } catch (error) {
    if (transactionOuverte) await client.query("ROLLBACK").catch(() => {});
    console.error("Erreur vérification inscription :", error.message);
    if (error.code === "23505") {
      return res.status(409).json({ error: "Ce numéro de téléphone possède déjà un compte." });
    }
    return res.status(500).json({ error: "Impossible de vérifier le code ou de créer le compte." });
  } finally {
    client.release();
  }
});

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
    const { telephone, mot_de_passe } = req.body;
    if (!telephone || !mot_de_passe) {
      return res.status(400).json({ error: "Téléphone et mot de passe obligatoires." });
    }

    const result = await pool.query(
      `SELECT id, nom, telephone, mot_de_passe, role
       FROM utilisateurs WHERE telephone = $1`,
      [textePropre(telephone)]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: "Téléphone ou mot de passe incorrect." });
    }

    const utilisateur = result.rows[0];
    const motDePasseValide = await bcrypt.compare(
      String(mot_de_passe),
      utilisateur.mot_de_passe
    );
    if (!motDePasseValide) {
      return res.status(401).json({ error: "Téléphone ou mot de passe incorrect." });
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
    return res.status(500).json({ error: "Erreur pendant la connexion." });
  }
});

// =====================================
// 10. COMPTE CONNECTÉ
// =====================================

app.get("/api/auth/me", authentifier, (req, res) => {
  res.json({ user: req.utilisateur });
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
    imageStorage: imageStorageConfigured ? "configuration présente" : "non configuré",
    accounts: "activés",
    registrationVerification: "code de démonstration activé",
    maxPhotosParAnnonce: 3,
    reports: "activés",
    favorites: "activés",
    messaging: "activée",
    commandes: "paiement à la livraison activé",
    livraison: "tarifs définis par les vendeurs",
    avisVendeurs: "activés après livraison",
    administration: process.env.ADMIN_TELEPHONE ? "configurée" : "non configurée",
    message: "Bienvenue sur la marketplace du Sénégal 🇸🇳"
  });
});

// =====================================
// 12. CATÉGORIES
// =====================================

app.get("/api/categories", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT categorie FROM produits
       WHERE categorie IS NOT NULL AND categorie <> ''
       ORDER BY categorie`
    );
    return res.json(result.rows.map(row => row.categorie));
  } catch (error) {
    console.error("Erreur catégories :", error.message);
    return res.status(500).json({ error: "Impossible de charger les catégories." });
  }
});

// =====================================
// 13. LISTE DES ANNONCES
// =====================================

app.get("/api/products", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, nom, description, prix, categorie, telephone_vendeur,
              image_url, image_urls, utilisateur_id, created_at
       FROM produits ORDER BY created_at DESC`
    );
    return res.json(result.rows);
  } catch (error) {
    console.error("Erreur produits :", error.message);
    return res.status(500).json({ error: "Impossible de charger les annonces." });
  }
});

// =====================================
// 14. FAVORIS
// =====================================

app.get("/api/favorites", authentifier, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT p.*, f.created_at AS date_ajout_favori
       FROM favoris f
       INNER JOIN produits p ON p.id = f.produit_id
       WHERE f.utilisateur_id = $1
       ORDER BY f.created_at DESC`,
      [req.utilisateur.id]
    );
    return res.json({ total: result.rows.length, favoris: result.rows });
  } catch (error) {
    console.error("Erreur favoris :", error.message);
    return res.status(500).json({ error: "Impossible de charger tes favoris." });
  }
});

app.post("/api/products/:id/favorite", authentifier, async (req, res) => {
  try {
    const productId = nombreValide(req.params.id);
    if (!productId) return res.status(400).json({ error: "Identifiant d'annonce invalide." });

    const produit = await pool.query(`SELECT id FROM produits WHERE id = $1`, [productId]);
    if (produit.rows.length === 0) {
      return res.status(404).json({ error: "Cette annonce n'existe plus." });
    }

    const result = await pool.query(
      `INSERT INTO favoris (utilisateur_id, produit_id)
       VALUES ($1, $2)
       ON CONFLICT (utilisateur_id, produit_id) DO NOTHING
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
    return res.status(500).json({ error: "Impossible d'ajouter cette annonce aux favoris." });
  }
});

app.delete("/api/products/:id/favorite", authentifier, async (req, res) => {
  try {
    const productId = nombreValide(req.params.id);
    if (!productId) return res.status(400).json({ error: "Identifiant d'annonce invalide." });

    await pool.query(
      `DELETE FROM favoris WHERE utilisateur_id = $1 AND produit_id = $2`,
      [req.utilisateur.id, productId]
    );
    return res.json({ message: "Annonce retirée de tes favoris.", favori: false });
  } catch (error) {
    console.error("Erreur suppression favori :", error.message);
    return res.status(500).json({ error: "Impossible de retirer cette annonce des favoris." });
  }
});

// =====================================
// 15. ENVOI PHOTO CLOUDINARY
// =====================================

async function envoyerPhotoCloudinary(buffer, mimetype, nomFichier) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  if (!cloudName) throw new Error("Nom du nuage Cloudinary manquant dans Render.");

  const formulaire = new FormData();
  const photo = new Blob([buffer], { type: mimetype });
  formulaire.append("file", photo, nomFichier || "photo-produit");
  formulaire.append("upload_preset", CLOUDINARY_PRESET);

  const url = `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`;
  const reponse = await fetch(url, { method: "POST", body: formulaire });
  const resultat = await reponse.json();

  if (!reponse.ok) {
    throw new Error(resultat.error?.message || "Échec de l'envoi de la photo à Cloudinary.");
  }
  if (!resultat.secure_url) {
    throw new Error("Cloudinary n'a pas retourné de lien pour la photo.");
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
  upload.fields([{ name: "photos", maxCount: 3 }, { name: "photo", maxCount: 1 }]),
  async (req, res) => {
    try {
      const { nom, description, prix, categorie, image_url } = req.body;
      const nomPropre = textePropre(nom);
      const categoriePropre = textePropre(categorie);

      if (!nomPropre || !prix || !categoriePropre) {
        return res.status(400).json({ error: "Nom, prix et catégorie sont obligatoires." });
      }
      if (nomPropre.length > 120) return res.status(400).json({ error: "Le nom de l'annonce est trop long." });
      if (categoriePropre.length > 100) return res.status(400).json({ error: "La catégorie est trop longue." });
      if (String(description || "").length > 5000) {
        return res.status(400).json({ error: "La description ne doit pas dépasser 5 000 caractères." });
      }

      const prixNombre = Number(prix);
      if (!Number.isFinite(prixNombre) || prixNombre <= 0) {
        return res.status(400).json({ error: "Le prix doit être un nombre supérieur à zéro." });
      }

      const fichiers = [...(req.files?.photos || []), ...(req.files?.photo || [])];
      if (fichiers.length > 3) {
        return res.status(400).json({ error: "Tu peux ajouter 3 photos maximum par annonce." });
      }

      let images = [];
      if (fichiers.length > 0) {
        if (!imageStorageConfigured) {
          return res.status(500).json({ error: "Le stockage des photos n'est pas configuré." });
        }
        images = await Promise.all(fichiers.map(f =>
          envoyerPhotoCloudinary(f.buffer, f.mimetype, f.originalname)
        ));
      } else if (image_url) {
        images = [String(image_url)];
      }

      const result = await pool.query(
        `INSERT INTO produits
         (nom, description, prix, categorie, telephone_vendeur, image_url, image_urls, utilisateur_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          nomPropre, textePropre(description), prixNombre, categoriePropre,
          req.utilisateur.telephone, images[0] || null, images, req.utilisateur.id
        ]
      );

      return res.status(201).json({
        message: "Annonce publiée avec succès.",
        product: result.rows[0]
      });
    } catch (error) {
      console.error("Erreur publication :", error.message);
      return res.status(500).json({ error: error.message || "Impossible de publier cette annonce." });
    }
  }
);

// =====================================
// 16 BIS. MES ANNONCES
// =====================================

app.get("/api/my-products", authentifier, vendeurSeulement, async (req, res) => {
  try {
    const utilisateurId = req.utilisateur.id;
    const telephone = textePropre(req.utilisateur.telephone);

    await pool.query(
      `UPDATE produits SET utilisateur_id = $1
       WHERE utilisateur_id IS NULL
       AND BTRIM(COALESCE(telephone_vendeur, '')) = $2`,
      [utilisateurId, telephone]
    );

    const result = await pool.query(
      `SELECT * FROM produits WHERE utilisateur_id = $1 ORDER BY created_at DESC`,
      [utilisateurId]
    );

    return res.json({
      total: result.rows.length,
      products: result.rows,
      annonces: result.rows,
      produits: result.rows
    });
  } catch (error) {
    console.error("Erreur mes annonces :", error.message);
    return res.status(500).json({ error: "Impossible de charger tes annonces." });
  }
});

// =====================================
// MODIFICATION D'UNE ANNONCE
// =====================================

async function modifierMonAnnonce(req, res) {
  try {
    const productId = nombreValide(req.params.id);
    if (!productId) return res.status(400).json({ error: "Identifiant d'annonce invalide." });

    const annonce = await pool.query(
      `SELECT * FROM produits WHERE id = $1 AND utilisateur_id = $2`,
      [productId, req.utilisateur.id]
    );
    if (annonce.rows.length === 0) {
      return res.status(404).json({ error: "Annonce introuvable ou tu ne possèdes pas cette annonce." });
    }

    const ancienne = annonce.rows[0];
    const nom = req.body.nom !== undefined ? textePropre(req.body.nom) : ancienne.nom;
    const description = req.body.description !== undefined ? textePropre(req.body.description) : ancienne.description || "";
    const categorie = req.body.categorie !== undefined ? textePropre(req.body.categorie) : ancienne.categorie || "";
    const prix = req.body.prix !== undefined ? Number(req.body.prix) : Number(ancienne.prix);

    if (!nom || nom.length > 120) {
      return res.status(400).json({ error: "Le nom est obligatoire et ne doit pas dépasser 120 caractères." });
    }
    if (!categorie || categorie.length > 100) {
      return res.status(400).json({ error: "La catégorie est obligatoire et ne doit pas dépasser 100 caractères." });
    }
    if (!Number.isFinite(prix) || prix <= 0) {
      return res.status(400).json({ error: "Le prix doit être supérieur à zéro." });
    }
    if (description.length > 5000) {
      return res.status(400).json({ error: "La description ne doit pas dépasser 5 000 caractères." });
    }

    let images = Array.isArray(ancienne.image_urls) ? ancienne.image_urls : [];
    if (images.length === 0 && ancienne.image_url) images = [ancienne.image_url];

    const fichiers = [...(req.files?.photos || []), ...(req.files?.photo || [])];
    if (fichiers.length > 3) return res.status(400).json({ error: "Tu peux ajouter 3 photos maximum." });

    if (fichiers.length > 0) {
      if (!imageStorageConfigured) {
        return res.status(500).json({ error: "Le stockage des photos n'est pas configuré." });
      }
      images = await Promise.all(fichiers.map(f =>
        envoyerPhotoCloudinary(f.buffer, f.mimetype, f.originalname)
      ));
    } else if (req.body.image_url !== undefined) {
      const nouvelleImage = textePropre(req.body.image_url);
      images = nouvelleImage ? [nouvelleImage] : [];
    }

    const result = await pool.query(
      `UPDATE produits
       SET nom = $1, description = $2, prix = $3, categorie = $4,
           image_url = $5, image_urls = $6
       WHERE id = $7 AND utilisateur_id = $8
       RETURNING *`,
      [nom, description, prix, categorie, images[0] || null, images, productId, req.utilisateur.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Annonce introuvable ou accès refusé." });
    }
    return res.json({ message: "Ton annonce a été modifiée avec succès.", product: result.rows[0] });
  } catch (error) {
    console.error("Erreur modification annonce :", error.message);
    return res.status(500).json({ error: "Impossible de modifier cette annonce." });
  }
}

app.patch(
  "/api/products/:id",
  authentifier,
  vendeurSeulement,
  upload.fields([{ name: "photos", maxCount: 3 }, { name: "photo", maxCount: 1 }]),
  modifierMonAnnonce
);
app.put(
  "/api/products/:id",
  authentifier,
  vendeurSeulement,
  upload.fields([{ name: "photos", maxCount: 3 }, { name: "photo", maxCount: 1 }]),
  modifierMonAnnonce
);

// =====================================
// SUPPRIMER UNE ANNONCE
// =====================================

app.delete("/api/products/:id", authentifier, vendeurSeulement, async (req, res) => {
  try {
    const productId = nombreValide(req.params.id);
    if (!productId) return res.status(400).json({ error: "Identifiant d'annonce invalide." });

    const result = await pool.query(
      `DELETE FROM produits WHERE id = $1 AND utilisateur_id = $2 RETURNING id, nom`,
      [productId, req.utilisateur.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Annonce introuvable ou tu ne possèdes pas cette annonce." });
    }
    return res.json({ message: "Ton annonce a été supprimée avec succès.", produit: result.rows[0] });
  } catch (error) {
    console.error("Erreur suppression annonce :", error.message);
    return res.status(500).json({ error: "Impossible de supprimer cette annonce." });
  }
});

// =====================================
// 17. SIGNALER UNE ANNONCE
// =====================================

app.post("/api/products/:id/report", authentifier, async (req, res) => {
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

    if (!productId) return res.status(400).json({ error: "Identifiant d'annonce invalide." });
    if (!motifsAutorises.includes(motif)) {
      return res.status(400).json({ error: "Choisis un motif de signalement valide." });
    }
    if (details.length > 1000) {
      return res.status(400).json({ error: "Les détails ne doivent pas dépasser 1 000 caractères." });
    }

    const produit = await pool.query(
      `SELECT id, utilisateur_id FROM produits WHERE id = $1`,
      [productId]
    );
    if (produit.rows.length === 0) {
      return res.status(404).json({ error: "Cette annonce n'existe plus." });
    }
    if (produit.rows[0].utilisateur_id &&
        Number(produit.rows[0].utilisateur_id) === Number(req.utilisateur.id)) {
      return res.status(403).json({ error: "Tu ne peux pas signaler ta propre annonce." });
    }

    await pool.query(
      `INSERT INTO signalements (produit_id, utilisateur_id, motif, details)
       VALUES ($1, $2, $3, $4)`,
      [productId, req.utilisateur.id, motif, details]
    );
    return res.status(201).json({
      message: "Merci. Ton signalement a été envoyé à l'équipe DIAAY-MA."
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({ error: "Tu as déjà signalé cette annonce." });
    }
    console.error("Erreur signalement :", error.message);
    return res.status(500).json({ error: "Impossible d'enregistrer le signalement." });
  }
});

// =====================================
// 18. CENTRE DE NOTIFICATIONS
// =====================================

app.get("/api/notifications", authentifier, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, type, titre, contenu, lien, lu_at, created_at
       FROM notifications
       WHERE utilisateur_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT 50`,
      [req.utilisateur.id]
    );
    const unread = await pool.query(
      `SELECT COUNT(*)::int AS nombre
       FROM notifications
       WHERE utilisateur_id = $1 AND lu_at IS NULL`,
      [req.utilisateur.id]
    );
    return res.json({ notifications: result.rows, non_lues: unread.rows[0].nombre });
  } catch (error) {
    console.error("Erreur lecture notifications :", error.message);
    return res.status(500).json({ error: "Impossible de charger les notifications." });
  }
});

app.patch("/api/notifications/:id/read", authentifier, async (req, res) => {
  const id = nombreValide(req.params.id);
  if (!id) return res.status(400).json({ error: "Identifiant de notification invalide." });
  try {
    const result = await pool.query(
      `UPDATE notifications
       SET lu_at = COALESCE(lu_at, NOW())
       WHERE id = $1 AND utilisateur_id = $2
       RETURNING id, lu_at`,
      [id, req.utilisateur.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: "Notification introuvable." });
    return res.json({ message: "Notification marquée comme lue." });
  } catch (error) {
    console.error("Erreur lecture notification :", error.message);
    return res.status(500).json({ error: "Impossible de mettre à jour cette notification." });
  }
});

app.patch("/api/notifications/read-all", authentifier, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE notifications SET lu_at = NOW()
       WHERE utilisateur_id = $1 AND lu_at IS NULL`,
      [req.utilisateur.id]
    );
    return res.json({ message: "Toutes les notifications sont lues.", nombre: result.rowCount });
  } catch (error) {
    console.error("Erreur lecture notifications :", error.message);
    return res.status(500).json({ error: "Impossible de mettre à jour les notifications." });
  }
});

// =====================================
// 19. MESSAGERIE PRIVÉE
// =====================================

app.post("/api/products/:id/messages", authentifier, async (req, res) => {
  try {
    const produitId = nombreValide(req.params.id);
    const contenu = textePropre(req.body.contenu);

    if (!produitId) return res.status(400).json({ error: "Identifiant d'annonce invalide." });
    if (!contenu || contenu.length > 3000) {
      return res.status(400).json({ error: "Le message doit contenir entre 1 et 3 000 caractères." });
    }

    const produit = await pool.query(
      `SELECT id, nom, utilisateur_id FROM produits WHERE id = $1`,
      [produitId]
    );
    if (produit.rows.length === 0) {
      return res.status(404).json({ error: "Cette annonce n'existe plus." });
    }

    const acheteurId = req.utilisateur.id;
    const vendeurId = produit.rows[0].utilisateur_id;

    if (!vendeurId) {
      return res.status(400).json({
        error: "Le vendeur de cette annonce n'est pas encore associé à un compte."
      });
    }
    if (Number(vendeurId) === Number(acheteurId)) {
      return res.status(403).json({ error: "Tu ne peux pas envoyer un message à propos de ta propre annonce." });
    }

    const ancienneConversation = await pool.query(
      `SELECT id, vendeur_id FROM conversations
       WHERE produit_id = $1 AND acheteur_id = $2`,
      [produitId, acheteurId]
    );

    let conversationId;
    if (ancienneConversation.rows.length > 0) {
      if (Number(ancienneConversation.rows[0].vendeur_id) !== Number(vendeurId)) {
        await pool.query(
          `UPDATE conversations SET vendeur_id = $1, updated_at = NOW()
           WHERE id = $2`,
          [vendeurId, ancienneConversation.rows[0].id]
        );
      }
      conversationId = ancienneConversation.rows[0].id;
    } else {
      const conversation = await pool.query(
        `INSERT INTO conversations (produit_id, acheteur_id, vendeur_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (produit_id, acheteur_id)
         DO UPDATE SET updated_at = NOW()
         RETURNING id`,
        [produitId, acheteurId, vendeurId]
      );
      conversationId = conversation.rows[0].id;
    }

    const nouveauMessage = await pool.query(
      `INSERT INTO messages (conversation_id, expediteur_id, contenu)
       VALUES ($1, $2, $3)
       RETURNING id, conversation_id, expediteur_id, contenu, lu_at, created_at`,
      [conversationId, acheteurId, contenu]
    );

    await pool.query(
      `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
      [conversationId]
    );

    await creerNotification(
      vendeurId,
      "message",
      "Nouveau message",
      `Tu as reçu un message au sujet de l'annonce « ${produit.rows[0].nom} ».`,
      `#conversation-${conversationId}`
    );

    return res.status(201).json({
      message: "Message envoyé.",
      conversation_id: conversationId,
      message_data: nouveauMessage.rows[0]
    });
  } catch (error) {
    console.error("Erreur nouveau message :", error.message);
    return res.status(500).json({ error: "Impossible d'envoyer ce message." });
  }
});

app.get("/api/conversations", authentifier, async (req, res) => {
  try {
    const utilisateurId = req.utilisateur.id;
    const result = await pool.query(
      `SELECT
         c.id, c.produit_id, c.created_at, c.updated_at,
         p.nom AS produit_nom,
         CASE WHEN c.acheteur_id = $1 THEN vendeur.nom ELSE acheteur.nom END AS autre_nom,
         CASE WHEN c.acheteur_id = $1 THEN vendeur.telephone ELSE acheteur.telephone END AS autre_telephone,
         dernier.contenu AS dernier_message,
         dernier.created_at AS date_dernier_message,
         (
           SELECT COUNT(*)::INTEGER
           FROM messages m
           WHERE m.conversation_id = c.id
             AND m.expediteur_id <> $1
             AND m.lu_at IS NULL
         ) AS non_lus
       FROM conversations c
       LEFT JOIN produits p ON p.id = c.produit_id
       INNER JOIN utilisateurs acheteur ON acheteur.id = c.acheteur_id
       INNER JOIN utilisateurs vendeur ON vendeur.id = c.vendeur_id
       LEFT JOIN LATERAL (
         SELECT contenu, created_at
         FROM messages
         WHERE conversation_id = c.id
         ORDER BY created_at DESC, id DESC
         LIMIT 1
       ) dernier ON TRUE
       WHERE c.acheteur_id = $1 OR c.vendeur_id = $1
       ORDER BY c.updated_at DESC`,
      [utilisateurId]
    );

    const totalNonLus = result.rows.reduce(
      (total, conversation) => total + Number(conversation.non_lus || 0),
      0
    );
    return res.json({
      total: result.rows.length,
      non_lus: totalNonLus,
      conversations: result.rows
    });
  } catch (error) {
    console.error("Erreur liste conversations :", error.message);
    return res.status(500).json({ error: "Impossible de charger tes conversations." });
  }
});

app.get("/api/conversations/:id/messages", authentifier, async (req, res) => {
  try {
    const conversationId = nombreValide(req.params.id);
    const utilisateurId = req.utilisateur.id;
    if (!conversationId) {
      return res.status(400).json({ error: "Identifiant de conversation invalide." });
    }

    const conversation = await pool.query(
      `SELECT c.id, c.produit_id, c.acheteur_id, c.vendeur_id,
              c.created_at, c.updated_at, p.nom AS produit_nom
       FROM conversations c
       LEFT JOIN produits p ON p.id = c.produit_id
       WHERE c.id = $1 AND (c.acheteur_id = $2 OR c.vendeur_id = $2)`,
      [conversationId, utilisateurId]
    );
    if (conversation.rows.length === 0) {
      return res.status(404).json({ error: "Conversation introuvable." });
    }

    await pool.query(
      `UPDATE messages SET lu_at = NOW()
       WHERE conversation_id = $1
         AND expediteur_id <> $2
         AND lu_at IS NULL`,
      [conversationId, utilisateurId]
    );

    const messages = await pool.query(
      `SELECT m.id, m.conversation_id, m.expediteur_id, m.contenu,
              m.lu_at, m.created_at, u.nom AS expediteur_nom
       FROM messages m
       INNER JOIN utilisateurs u ON u.id = m.expediteur_id
       WHERE m.conversation_id = $1
       ORDER BY m.created_at ASC, m.id ASC`,
      [conversationId]
    );

    return res.json({
      conversation: conversation.rows[0],
      total: messages.rows.length,
      messages: messages.rows
    });
  } catch (error) {
    console.error("Erreur lecture messages :", error.message);
    return res.status(500).json({ error: "Impossible de charger les messages." });
  }
});

app.post("/api/conversations/:id/messages", authentifier, async (req, res) => {
  try {
    const conversationId = nombreValide(req.params.id);
    const contenu = textePropre(req.body.contenu);
    const utilisateurId = req.utilisateur.id;

    if (!conversationId) {
      return res.status(400).json({ error: "Identifiant de conversation invalide." });
    }
    if (!contenu || contenu.length > 3000) {
      return res.status(400).json({ error: "Le message doit contenir entre 1 et 3 000 caractères." });
    }

    const conversation = await pool.query(
      `SELECT id, acheteur_id, vendeur_id FROM conversations
       WHERE id = $1 AND (acheteur_id = $2 OR vendeur_id = $2)`,
      [conversationId, utilisateurId]
    );
    if (conversation.rows.length === 0) {
      return res.status(404).json({ error: "Conversation introuvable." });
    }

    const nouveauMessage = await pool.query(
      `INSERT INTO messages (conversation_id, expediteur_id, contenu)
       VALUES ($1, $2, $3)
       RETURNING id, conversation_id, expediteur_id, contenu, lu_at, created_at`,
      [conversationId, utilisateurId, contenu]
    );
    await pool.query(
      `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
      [conversationId]
    );

    const participants = conversation.rows[0];
    const destinataireId = Number(participants.acheteur_id) === Number(utilisateurId)
      ? participants.vendeur_id
      : participants.acheteur_id;
    await creerNotification(
      destinataireId,
      "message",
      "Nouveau message",
      "Tu as reçu un nouveau message dans une conversation DIAAY-MA.",
      `#conversation-${conversationId}`
    );

    return res.status(201).json({
      message: "Réponse envoyée.",
      message_data: nouveauMessage.rows[0]
    });
  } catch (error) {
    console.error("Erreur réponse message :", error.message);
    return res.status(500).json({ error: "Impossible d'envoyer ta réponse." });
  }
});

// =====================================
// 20. COMMANDES, LIVRAISON ET AVIS VENDEURS
// =====================================

function zoneLivraisonValide(zone) {
  return ["dakar", "banlieue", "regions"].includes(textePropre(zone));
}

async function obtenirVendeurProduit(produit) {
  if (produit.utilisateur_id) return Number(produit.utilisateur_id);
  const telephone = textePropre(produit.telephone_vendeur);
  if (!telephone) return null;

  const vendeur = await pool.query(
    `SELECT id FROM utilisateurs WHERE telephone = $1 LIMIT 1`,
    [telephone]
  );
  return vendeur.rows.length ? Number(vendeur.rows[0].id) : null;
}

async function obtenirTarifLivraison(vendeurId, zone) {
  const result = await pool.query(
    `SELECT frais FROM tarifs_livraison
     WHERE vendeur_id = $1 AND zone = $2 LIMIT 1`,
    [vendeurId, zone]
  );
  if (!result.rows.length) return 0;
  const valeur = Number(result.rows[0].frais || 0);
  return Number.isFinite(valeur) && valeur >= 0 ? valeur : 0;
}

app.post("/api/orders/quote", authentifier, async (req, res) => {
  try {
    const productId = nombreValide(req.body.product_id);
    const zone = textePropre(req.body.zone_livraison);
    if (!productId) return res.status(400).json({ error: "Identifiant de produit invalide." });
    if (!zoneLivraisonValide(zone)) {
      return res.status(400).json({ error: "Choisis une zone de livraison valide." });
    }

    const produitResult = await pool.query(
      `SELECT id, nom, prix, utilisateur_id, telephone_vendeur
       FROM produits WHERE id = $1`,
      [productId]
    );
    if (!produitResult.rows.length) {
      return res.status(404).json({ error: "Cette annonce n'existe plus." });
    }

    const produit = produitResult.rows[0];
    const vendeurId = await obtenirVendeurProduit(produit);
    if (!vendeurId || vendeurId === Number(req.utilisateur.id)) {
      return res.status(400).json({ error: "Cette annonce ne peut pas recevoir de commande." });
    }

    const frais = await obtenirTarifLivraison(vendeurId, zone);
    return res.json({
      product_id: productId,
      prix_produit: Number(produit.prix),
      frais_livraison: frais,
      montant_total: Number(produit.prix) + frais,
      zone_livraison: zone
    });
  } catch (error) {
    console.error("Erreur devis livraison :", error.message);
    return res.status(500).json({ error: "Impossible de calculer les frais de livraison." });
  }
});

app.post("/api/orders", authentifier, async (req, res) => {
  try {
    const productId = nombreValide(req.body.product_id);
    const zone = textePropre(req.body.zone_livraison);
    const nomAcheteur = textePropre(req.body.nom_acheteur);
    const telephoneAcheteur = textePropre(req.body.telephone_acheteur);
    const adresse = textePropre(req.body.adresse_livraison);

    if (!productId) return res.status(400).json({ error: "Identifiant de produit invalide." });
    if (!zoneLivraisonValide(zone)) {
      return res.status(400).json({ error: "Choisis une zone de livraison valide." });
    }
    if (!nomAcheteur || nomAcheteur.length > 100) {
      return res.status(400).json({ error: "Saisis un nom valide (100 caractères maximum)." });
    }
    if (!telephoneAcheteur || telephoneAcheteur.length > 30) {
      return res.status(400).json({ error: "Saisis un numéro de téléphone valide." });
    }
    if (!adresse || adresse.length > 1000) {
      return res.status(400).json({ error: "Saisis une adresse de livraison (1 000 caractères maximum)." });
    }

    const produitResult = await pool.query(
      `SELECT id, nom, prix, utilisateur_id, telephone_vendeur
       FROM produits WHERE id = $1`,
      [productId]
    );
    if (!produitResult.rows.length) {
      return res.status(404).json({ error: "Cette annonce n'existe plus." });
    }

    const produit = produitResult.rows[0];
    const vendeurId = await obtenirVendeurProduit(produit);
    if (!vendeurId) {
      return res.status(400).json({
        error: "Le vendeur doit posséder un compte DIAAY-MA pour recevoir cette commande."
      });
    }
    if (vendeurId === Number(req.utilisateur.id)) {
      return res.status(403).json({ error: "Tu ne peux pas commander ton propre produit." });
    }

    const prix = Number(produit.prix);
    if (!Number.isFinite(prix) || prix <= 0) {
      return res.status(400).json({ error: "Le prix de cette annonce est invalide." });
    }

    const frais = await obtenirTarifLivraison(vendeurId, zone);
    const total = prix + frais;

    const result = await pool.query(
      `INSERT INTO commandes
       (produit_id, produit_nom, prix_produit, acheteur_id, vendeur_id,
        nom_acheteur, telephone_acheteur, zone_livraison, adresse_livraison,
        frais_livraison, montant_total)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id, produit_nom, prix_produit, frais_livraison, montant_total,
                 zone_livraison, statut, created_at`,
      [
        productId, produit.nom, prix, req.utilisateur.id, vendeurId,
        nomAcheteur, telephoneAcheteur, zone, adresse, frais, total
      ]
    );

    await creerNotification(
      vendeurId,
      "commande",
      "Nouvelle commande",
      `Tu as reçu une commande pour « ${produit.nom} ».`,
      "#orders"
    );

    return res.status(201).json({
      message: "Commande enregistrée. Paiement à la livraison.",
      commande: result.rows[0]
    });
  } catch (error) {
    console.error("Erreur création commande :", error.message);
    return res.status(500).json({ error: "Impossible d'enregistrer cette commande." });
  }
});

app.get("/api/orders", authentifier, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, produit_id, produit_nom, prix_produit, frais_livraison,
              montant_total, zone_livraison, adresse_livraison,
              acheteur_id, vendeur_id, nom_acheteur, telephone_acheteur,
              statut, avis_note, avis_commentaire, avis_created_at,
              created_at, updated_at,
              (acheteur_id = $1) AS est_acheteur,
              (vendeur_id = $1) AS est_vendeur
       FROM commandes
       WHERE acheteur_id = $1 OR vendeur_id = $1
       ORDER BY created_at DESC, id DESC`,
      [req.utilisateur.id]
    );
    return res.json({ total: result.rows.length, commandes: result.rows });
  } catch (error) {
    console.error("Erreur liste commandes :", error.message);
    return res.status(500).json({ error: "Impossible de charger les commandes." });
  }
});

app.patch("/api/orders/:id/status", authentifier, vendeurSeulement, async (req, res) => {
  try {
    const id = nombreValide(req.params.id);
    const statut = textePropre(req.body.statut);
    if (!id) return res.status(400).json({ error: "Identifiant de commande invalide." });
    if (!["confirmee", "livree", "annulee"].includes(statut)) {
      return res.status(400).json({ error: "Statut de commande invalide." });
    }

    const result = await pool.query(
      `UPDATE commandes
       SET statut = $1, updated_at = NOW()
       WHERE id = $2 AND vendeur_id = $3
         AND statut IN ('en_attente', 'confirmee')
       RETURNING id, statut, acheteur_id, produit_nom`,
      [statut, id, req.utilisateur.id]
    );
    if (!result.rows.length) {
      return res.status(404).json({
        error: "Commande introuvable, déjà terminée ou tu ne peux pas la modifier."
      });
    }
    const commande = result.rows[0];
    const libelleStatut = {
      confirmee: "confirmée",
      livree: "livrée",
      annulee: "annulée"
    }[commande.statut] || commande.statut;
    await creerNotification(
      commande.acheteur_id,
      "commande_statut",
      "Mise à jour de commande",
      `Ta commande pour « ${commande.produit_nom} » a été ${libelleStatut}.`,
      "#orders"
    );
    return res.json({ message: "Statut de la commande mis à jour.", commande });
  } catch (error) {
    console.error("Erreur statut commande :", error.message);
    return res.status(500).json({ error: "Impossible de modifier cette commande." });
  }
});

app.patch("/api/orders/:id/cancel", authentifier, async (req, res) => {
  try {
    const id = nombreValide(req.params.id);
    if (!id) return res.status(400).json({ error: "Identifiant de commande invalide." });

    const result = await pool.query(
      `UPDATE commandes
       SET statut = 'annulee', updated_at = NOW()
       WHERE id = $1 AND acheteur_id = $2 AND statut = 'en_attente'
       RETURNING id, statut, vendeur_id, produit_nom`,
      [id, req.utilisateur.id]
    );
    if (!result.rows.length) {
      return res.status(404).json({
        error: "Commande introuvable ou elle ne peut plus être annulée."
      });
    }
    const commande = result.rows[0];
    await creerNotification(
      commande.vendeur_id,
      "commande_annulee",
      "Commande annulée",
      `L'acheteur a annulé la commande pour « ${commande.produit_nom} ».`,
      "#orders"
    );
    return res.json({ message: "Commande annulée.", commande });
  } catch (error) {
    console.error("Erreur annulation commande :", error.message);
    return res.status(500).json({ error: "Impossible d'annuler cette commande." });
  }
});

app.post("/api/orders/:id/review", authentifier, async (req, res) => {
  try {
    const id = nombreValide(req.params.id);
    const note = Number(req.body.note);
    const commentaire = textePropre(req.body.commentaire);

    if (!id) return res.status(400).json({ error: "Identifiant de commande invalide." });
    if (!Number.isInteger(note) || note < 1 || note > 5) {
      return res.status(400).json({ error: "La note doit être comprise entre 1 et 5 étoiles." });
    }
    if (commentaire.length > 1000) {
      return res.status(400).json({ error: "Le commentaire ne doit pas dépasser 1 000 caractères." });
    }

    const result = await pool.query(
      `UPDATE commandes
       SET avis_note = $1, avis_commentaire = $2, avis_created_at = NOW(),
           updated_at = NOW()
       WHERE id = $3 AND acheteur_id = $4
         AND statut = 'livree' AND avis_note IS NULL
       RETURNING id, avis_note, avis_commentaire, avis_created_at`,
      [note, commentaire, id, req.utilisateur.id]
    );
    if (!result.rows.length) {
      return res.status(400).json({
        error: "Tu peux noter uniquement une commande livrée, et une seule fois."
      });
    }
    return res.status(201).json({
      message: "Merci ! Ton avis a été enregistré.",
      avis: result.rows[0]
    });
  } catch (error) {
    console.error("Erreur enregistrement avis :", error.message);
    return res.status(500).json({ error: "Impossible d'enregistrer ton avis." });
  }
});

// Avis publics d'un vendeur : aucune connexion n'est nécessaire.
app.get("/api/sellers/:id/reviews", async (req, res) => {
  try {
    const vendeurId = nombreValide(req.params.id);
    if (!vendeurId) {
      return res.status(400).json({ error: "Identifiant du vendeur invalide." });
    }

    const vendeur = await pool.query(
      `SELECT id, nom FROM utilisateurs WHERE id = $1`,
      [vendeurId]
    );
    if (!vendeur.rows.length) {
      return res.status(404).json({ error: "Vendeur introuvable." });
    }

    const result = await pool.query(
      `SELECT c.id AS commande_id,
              c.avis_note AS note,
              c.avis_commentaire AS commentaire,
              c.avis_created_at AS created_at,
              u.nom AS acheteur_nom
       FROM commandes c
       INNER JOIN utilisateurs u ON u.id = c.acheteur_id
       WHERE c.vendeur_id = $1
         AND c.statut = 'livree'
         AND c.avis_note IS NOT NULL
       ORDER BY c.avis_created_at DESC, c.id DESC`,
      [vendeurId]
    );

    const nombre = result.rows.length;
    const moyenne = nombre
      ? result.rows.reduce((total, avis) => total + Number(avis.note), 0) / nombre
      : 0;

    return res.json({
      vendeur: vendeur.rows[0],
      moyenne: Number(moyenne.toFixed(2)),
      nombre,
      avis: result.rows
    });
  } catch (error) {
    console.error("Erreur avis publics vendeur :", error.message);
    return res.status(500).json({
      error: "Impossible de charger les avis de ce vendeur."
    });
  }
});

// Le vendeur consulte uniquement les avis reçus sur ses propres commandes.
app.get("/api/seller/reviews", authentifier, vendeurSeulement, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT c.id AS commande_id, c.avis_note AS note,
              c.avis_commentaire AS commentaire,
              c.avis_created_at AS created_at,
              u.nom AS acheteur_nom
       FROM commandes c
       INNER JOIN utilisateurs u ON u.id = c.acheteur_id
       WHERE c.vendeur_id = $1
         AND c.statut = 'livree'
         AND c.avis_note IS NOT NULL
       ORDER BY c.avis_created_at DESC, c.id DESC`,
      [req.utilisateur.id]
    );
    const nombre = result.rows.length;
    const moyenne = nombre
      ? result.rows.reduce((total, avis) => total + Number(avis.note), 0) / nombre
      : 0;
    return res.json({
      nombre,
      moyenne: Number(moyenne.toFixed(2)),
      avis: result.rows
    });
  } catch (error) {
    console.error("Erreur avis vendeur :", error.message);
    return res.status(500).json({ error: "Impossible de charger les avis clients." });
  }
});

// Tarifs de livraison du vendeur connecté.
app.get("/api/delivery-fees", authentifier, vendeurSeulement, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT zone, frais FROM tarifs_livraison WHERE vendeur_id = $1`,
      [req.utilisateur.id]
    );
    const tarifs = { dakar: 0, banlieue: 0, regions: 0 };
    for (const ligne of result.rows) {
      if (Object.prototype.hasOwnProperty.call(tarifs, ligne.zone)) {
        tarifs[ligne.zone] = Number(ligne.frais || 0);
      }
    }
    return res.json({ tarifs });
  } catch (error) {
    console.error("Erreur lecture tarifs :", error.message);
    return res.status(500).json({ error: "Impossible de charger les tarifs de livraison." });
  }
});

app.put("/api/delivery-fees", authentifier, vendeurSeulement, async (req, res) => {
  const client = await pool.connect();
  try {
    const tarifs = req.body.tarifs || {};
    const zones = ["dakar", "banlieue", "regions"];
    const valeurs = zones.map(zone => Number(tarifs[zone]));

    if (!valeurs.every(value =>
      Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value <= 10000000
    )) {
      return res.status(400).json({
        error: "Les trois tarifs doivent être des nombres entiers positifs ou égaux à zéro."
      });
    }

    await client.query("BEGIN");
    for (let i = 0; i < zones.length; i++) {
      await client.query(
        `INSERT INTO tarifs_livraison (vendeur_id, zone, frais, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (vendeur_id, zone) DO UPDATE SET
           frais = EXCLUDED.frais, updated_at = NOW()`,
        [req.utilisateur.id, zones[i], valeurs[i]]
      );
    }
    await client.query("COMMIT");
    return res.json({
      message: "Tes tarifs de livraison ont été enregistrés.",
      tarifs: { dakar: valeurs[0], banlieue: valeurs[1], regions: valeurs[2] }
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Erreur enregistrement tarifs :", error.message);
    return res.status(500).json({ error: "Impossible d'enregistrer les tarifs de livraison." });
  } finally {
    client.release();
  }
});

// =====================================
// 20. ESPACE ADMINISTRATEUR
// =====================================

app.get("/api/admin/me", authentifier, administrateurSeulement, (req, res) => {
  res.json({
    message: "Bienvenue dans l'administration DIAAY-MA.",
    admin: req.utilisateur
  });
});

app.get("/api/admin/reports", authentifier, administrateurSeulement, async (req, res) => {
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
      LEFT JOIN produits p ON p.id = s.produit_id
      LEFT JOIN utilisateurs u ON u.id = s.utilisateur_id
      LEFT JOIN utilisateurs v ON v.id = p.utilisateur_id
      ORDER BY
        CASE
          WHEN s.statut = 'en_attente' THEN 0
          WHEN s.statut = 'examine' THEN 1
          ELSE 2
        END,
        s.created_at DESC
    `);
    return res.json({ total: result.rows.length, signalements: result.rows });
  } catch (error) {
    console.error("Erreur administration :", error.message);
    return res.status(500).json({ error: "Impossible de charger les signalements." });
  }
});

app.patch("/api/admin/reports/:id", authentifier, administrateurSeulement, async (req, res) => {
  try {
    const id = nombreValide(req.params.id);
    const statut = textePropre(req.body.statut);
    if (!id) return res.status(400).json({ error: "Identifiant de signalement invalide." });
    if (!["examine", "rejete"].includes(statut)) {
      return res.status(400).json({ error: "Statut invalide." });
    }

    const result = await pool.query(
      `UPDATE signalements SET statut = $1 WHERE id = $2 RETURNING id, statut`,
      [statut, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Signalement introuvable." });
    }
    return res.json({ message: "Signalement mis à jour.", signalement: result.rows[0] });
  } catch (error) {
    console.error("Erreur mise à jour :", error.message);
    return res.status(500).json({ error: "Impossible de modifier ce signalement." });
  }
});

app.delete("/api/admin/products/:id", authentifier, administrateurSeulement, async (req, res) => {
  try {
    const id = nombreValide(req.params.id);
    if (!id) return res.status(400).json({ error: "Identifiant d'annonce invalide." });

    const result = await pool.query(
      `DELETE FROM produits WHERE id = $1 RETURNING id, nom`,
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Annonce introuvable." });
    }
    return res.json({ message: "Annonce supprimée avec succès.", produit: result.rows[0] });
  } catch (error) {
    console.error("Erreur suppression :", error.message);
    return res.status(500).json({ error: "Impossible de supprimer cette annonce." });
  }
});

// =====================================
// 22. GESTION DES ERREURS
// =====================================

app.use((error, req, res, next) => {
  console.error("Erreur serveur :", error.message);

  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ error: "Chaque photo ne doit pas dépasser 5 Mo." });
    }
    if (error.code === "LIMIT_FILE_COUNT" || error.code === "LIMIT_UNEXPECTED_FILE") {
      return res.status(400).json({ error: "Tu peux ajouter 3 photos maximum par annonce." });
    }
  }

  if (error.message && error.message.includes("Format accepté")) {
    return res.status(400).json({ error: error.message });
  }
  return res.status(500).json({ error: "Une erreur est survenue sur le serveur." });
});

// =====================================
// 23. SITE WEB
// =====================================

// Autorise les moteurs de recherche à explorer le site.
app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(
    ["User-agent: *", "Allow: /", ""].join("\n")
  );
});

app.get("/google9b90919ff182d2de.html", (req, res) => {
  res.type("text/plain").send("google-site-verification: google9b90919ff182d2de.html");
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// =====================================
// 24. DÉMARRAGE
// =====================================

async function demarrerServeur() {
  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("La variable DATABASE_URL manque dans Render.");
    }
    if (!process.env.JWT_SECRET) {
      throw new Error("La variable JWT_SECRET manque dans Render.");
    }

    await initialiserBaseDeDonnees();

    app.listen(PORT, "0.0.0.0", () => {
      console.log("DIAAY-MA est démarré sur le port " + PORT);
    });
  } catch (error) {
    console.error("Impossible de démarrer DIAAY-MA :", error.message);
    process.exit(1);
  }
}

demarrerServeur();
