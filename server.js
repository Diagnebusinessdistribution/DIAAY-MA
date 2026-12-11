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

async function creerNotification(utilisateurId, type, titre, contenu, lien = "#account") {
  if (!utilisateurId) return;
  try {
    await pool.query(
      `INSERT INTO notifications (utilisateur_id, type, titre, contenu, lien)
       VALUES ($1, $2, $3, $4, $5)`,
      [utilisateurId, type, titre, contenu || "", lien || "#account"]
    );
  } catch (error) {
    // Une notification ne doit jamais empêcher une commande ou un message.
    console.error("Erreur création notification :", error.message);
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

  // Tables de messagerie : une conversation par acheteur et annonce.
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

  // =====================================
  // 20 BIS. LIVRAISON ET COMMANDES
  // Migration additive : aucune annonce, aucun compte et aucun message supprimé.
  // =====================================

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tarifs_livraison (
      id SERIAL PRIMARY KEY,
      vendeur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      zone VARCHAR(20) NOT NULL CHECK (zone IN ('dakar', 'banlieue', 'regions')),
      frais NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (frais >= 0),
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (vendeur_id, zone)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS commandes (
      id SERIAL PRIMARY KEY,
      produit_id INTEGER REFERENCES produits(id) ON DELETE SET NULL,
      acheteur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      vendeur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      produit_nom VARCHAR(120) NOT NULL,
      prix_produit NUMERIC(12, 2) NOT NULL CHECK (prix_produit > 0),
      zone_livraison VARCHAR(20) NOT NULL CHECK (zone_livraison IN ('dakar', 'banlieue', 'regions')),
      frais_livraison NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (frais_livraison >= 0),
      montant_total NUMERIC(12, 2) NOT NULL CHECK (montant_total > 0),
      adresse_livraison TEXT NOT NULL,
      telephone_acheteur VARCHAR(30) NOT NULL,
      nom_acheteur VARCHAR(100) NOT NULL,
      statut VARCHAR(20) NOT NULL DEFAULT 'en_attente'
        CHECK (statut IN ('en_attente', 'confirmee', 'livree', 'annulee')),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_commandes_acheteur_date ON commandes(acheteur_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_commandes_vendeur_date ON commandes(vendeur_id, created_at DESC)`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS avis_vendeurs (
      id SERIAL PRIMARY KEY,
      commande_id INTEGER NOT NULL UNIQUE REFERENCES commandes(id) ON DELETE CASCADE,
      acheteur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      vendeur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      note INTEGER NOT NULL CHECK (note BETWEEN 1 AND 5),
      commentaire TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CHECK (LENGTH(commentaire) <= 1000)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_avis_vendeurs_vendeur_date ON avis_vendeurs(vendeur_id, created_at DESC)`);

  // Notifications persistantes par utilisateur. Migration additive : aucune donnée existante n'est supprimée.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id SERIAL PRIMARY KEY,
      utilisateur_id INTEGER NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
      type VARCHAR(40) NOT NULL,
      titre VARCHAR(180) NOT NULL,
      contenu TEXT NOT NULL DEFAULT '',
      lien VARCHAR(300) NOT NULL DEFAULT '#account',
      lu_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_notifications_user_date ON notifications(utilisateur_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(utilisateur_id, lu_at)`);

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
  if (!req.utilisateur || req.utilisateur.role !== "vendeur") {
    return res.status(403).json({ error: "Seuls les vendeurs peuvent publier une annonce." });
  }
  return next();
}

function acheteurSeulement(req, res, next) {
  if (!req.utilisateur || req.utilisateur.role !== "acheteur") {
    return res.status(403).json({ error: "Seuls les acheteurs peuvent effectuer cette action." });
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
    const { nom, telephone, mot_de_passe, role } = req.body;
    const nomPropre = textePropre(nom);
    const telephonePropre = textePropre(telephone);
    const motDePasse = String(mot_de_passe || "");

    if (!nomPropre || !telephonePropre || !motDePasse || !role) {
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
    livraison: "gérée directement par les vendeurs",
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
      `SELECT p.id, p.nom, p.description, p.prix, p.categorie, p.telephone_vendeur,
              p.image_url, p.image_urls, p.utilisateur_id, p.created_at,
              COALESCE(ROUND(AVG(a.note)::numeric, 1), 0) AS vendeur_note_moyenne,
              COUNT(a.id)::int AS vendeur_nombre_avis
       FROM produits p
       LEFT JOIN avis_vendeurs a ON a.vendeur_id = p.utilisateur_id
       GROUP BY p.id
       ORDER BY p.created_at DESC`
    );
    return res.json(result.rows);
  } catch (error) {
    console.error("Erreur produits :", error.message);
    return res.status(500).json({ error: "Impossible de charger les annonces." });
  }
});

// Consultation publique de la réputation d'un vendeur depuis une annonce.
app.get("/api/sellers/:id/reviews", async (req, res) => {
  const sellerId = nombreValide(req.params.id);
  if (!sellerId) return res.status(400).json({ error: "Identifiant vendeur invalide." });
  try {
    const seller = await pool.query(
      `SELECT id, nom FROM utilisateurs WHERE id = $1 AND role = 'vendeur'`,
      [sellerId]
    );
    if (!seller.rows.length) return res.status(404).json({ error: "Vendeur introuvable." });
    const summary = await pool.query(
      `SELECT COALESCE(ROUND(AVG(note)::numeric, 1), 0) AS moyenne, COUNT(*)::int AS nombre
       FROM avis_vendeurs WHERE vendeur_id = $1`,
      [sellerId]
    );
    const reviews = await pool.query(
      `SELECT a.note, a.commentaire, a.created_at, 'Acheteur' AS acheteur_nom
       FROM avis_vendeurs a
       WHERE a.vendeur_id = $1
       ORDER BY a.created_at DESC LIMIT 30`,
      [sellerId]
    );
    return res.json({ vendeur: seller.rows[0], moyenne: Number(summary.rows[0].moyenne), nombre: summary.rows[0].nombre, avis: reviews.rows });
  } catch (error) {
    console.error("Erreur consultation publique des avis :", error.message);
    return res.status(500).json({ error: "Impossible de charger les avis de ce vendeur." });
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
// NOTIFICATIONS PERSONNELLES
// =====================================
app.get("/api/notifications", authentifier, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, type, titre, contenu, lien, lu_at, created_at
       FROM notifications WHERE utilisateur_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 50`,
      [req.utilisateur.id]
    );
    const unread = await pool.query(
      `SELECT COUNT(*)::int AS nombre FROM notifications
       WHERE utilisateur_id = $1 AND lu_at IS NULL`,
      [req.utilisateur.id]
    );
    return res.json({ notifications: result.rows, non_lues: unread.rows[0].nombre });
  } catch (error) {
    console.error("Erreur notifications :", error.message);
    return res.status(500).json({ error: "Impossible de charger les notifications." });
  }
});

app.patch("/api/notifications/:id/read", authentifier, async (req, res) => {
  const id = nombreValide(req.params.id);
  if (!id) return res.status(400).json({ error: "Notification invalide." });
  try {
    const result = await pool.query(
      `UPDATE notifications SET lu_at = COALESCE(lu_at, NOW())
       WHERE id = $1 AND utilisateur_id = $2 RETURNING id, lu_at`,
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
// 18. MESSAGERIE PRIVÉE
// =====================================

// Envoyer le premier message depuis une annonce.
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

    // Si le propriétaire de l'annonce a changé, on refuse de réutiliser
    // une ancienne conversation liée à un autre vendeur.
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
    await creerNotification(vendeurId, "message", "Nouveau message",
      (req.utilisateur.nom || "Un acheteur") + " t'a envoyé un message au sujet de « " + produit.rows[0].nom + " ».", "#account");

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

// Boîte de réception et conversations envoyées.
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

// Lire une conversation : seuls ses deux participants sont autorisés.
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

// Répondre dans une conversation existante.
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
    const destinataireId = Number(conversation.rows[0].acheteur_id) === Number(utilisateurId)
      ? conversation.rows[0].vendeur_id : conversation.rows[0].acheteur_id;
    await creerNotification(destinataireId, "message", "Nouveau message",
      (req.utilisateur.nom || "Un membre") + " t'a envoyé un nouveau message.", "#account");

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
// 19. ESPACE ADMINISTRATEUR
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
// 19 BIS. COMMANDES ET PAIEMENT À LA LIVRAISON
// =====================================

const ZONES_LIVRAISON = ["dakar", "banlieue", "regions"];

// Un vendeur consulte ses tarifs de livraison.
app.get("/api/delivery-fees", authentifier, vendeurSeulement, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT zone, frais FROM tarifs_livraison WHERE vendeur_id = $1`,
      [req.utilisateur.id]
    );
    const tarifs = { dakar: 0, banlieue: 0, regions: 0 };
    for (const row of result.rows) tarifs[row.zone] = Number(row.frais);
    return res.json({ tarifs });
  } catch (error) {
    console.error("Erreur tarifs livraison :", error.message);
    return res.status(500).json({ error: "Impossible de charger les tarifs de livraison." });
  }
});

// Le vendeur définit ses trois frais en FCFA.
app.put("/api/delivery-fees", authentifier, vendeurSeulement, async (req, res) => {
  const tarifs = req.body.tarifs || req.body;
  const valeurs = {};
  for (const zone of ZONES_LIVRAISON) {
    const montant = Number(tarifs[zone]);
    if (!Number.isFinite(montant) || montant < 0 || montant > 10000000) {
      return res.status(400).json({ error: "Indique un tarif valide et positif pour chaque zone." });
    }
    valeurs[zone] = Math.round(montant * 100) / 100;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const zone of ZONES_LIVRAISON) {
      await client.query(
        `INSERT INTO tarifs_livraison (vendeur_id, zone, frais)
         VALUES ($1, $2, $3)
         ON CONFLICT (vendeur_id, zone)
         DO UPDATE SET frais = EXCLUDED.frais, updated_at = CURRENT_TIMESTAMP`,
        [req.utilisateur.id, zone, valeurs[zone]]
      );
    }
    await client.query("COMMIT");
    return res.json({ message: "Tarifs de livraison enregistrés.", tarifs: valeurs });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Erreur sauvegarde tarifs :", error.message);
    return res.status(500).json({ error: "Impossible d'enregistrer les tarifs." });
  } finally {
    client.release();
  }
});

// Un acheteur passe une commande. Le paiement se fait en espèces à la livraison.
app.post("/api/orders", authentifier, acheteurSeulement, async (req, res) => {
  const productId = nombreValide(req.body.product_id || req.body.produit_id);
  const zone = textePropre(req.body.zone_livraison || req.body.zone).toLowerCase();
  const adresse = textePropre(req.body.adresse_livraison || req.body.adresse);
  const nomAcheteur = textePropre(req.body.nom_acheteur || req.utilisateur.nom);
  const telephoneAcheteur = textePropre(req.body.telephone_acheteur || req.utilisateur.telephone);

  if (!productId) return res.status(400).json({ error: "Annonce invalide." });
  if (!ZONES_LIVRAISON.includes(zone)) return res.status(400).json({ error: "Choisis une zone de livraison valide." });
  if (adresse.length < 5 || adresse.length > 1000) return res.status(400).json({ error: "Indique une adresse de livraison complète." });
  if (!nomAcheteur || nomAcheteur.length > 100 || telephoneAcheteur.length < 6 || telephoneAcheteur.length > 30) {
    return res.status(400).json({ error: "Nom et téléphone de livraison invalides." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const produitResult = await client.query(
      `SELECT p.id, p.nom, p.prix, p.utilisateur_id, p.telephone_vendeur,
              u.id AS vendeur_id
       FROM produits p
       LEFT JOIN utilisateurs u ON (
         u.id = p.utilisateur_id OR
         (p.utilisateur_id IS NULL AND u.telephone = p.telephone_vendeur)
       )
       WHERE p.id = $1
       LIMIT 1`,
      [productId]
    );
    if (!produitResult.rows.length || !produitResult.rows[0].vendeur_id) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Annonce ou compte vendeur introuvable." });
    }

    const produit = produitResult.rows[0];
    const vendeurId = Number(produit.vendeur_id);
    if (vendeurId === Number(req.utilisateur.id)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Tu ne peux pas commander ta propre annonce." });
    }

    const tarifResult = await client.query(
      `SELECT frais FROM tarifs_livraison WHERE vendeur_id = $1 AND zone = $2`,
      [vendeurId, zone]
    );
    const prix = Number(produit.prix);
    const frais = tarifResult.rows.length ? Number(tarifResult.rows[0].frais) : 0;
    const total = Math.round((prix + frais) * 100) / 100;

    const commandeResult = await client.query(
      `INSERT INTO commandes
       (produit_id, acheteur_id, vendeur_id, produit_nom, prix_produit,
        zone_livraison, frais_livraison, montant_total, adresse_livraison,
        telephone_acheteur, nom_acheteur)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [productId, req.utilisateur.id, vendeurId, produit.nom, prix, zone,
       frais, total, adresse, telephoneAcheteur, nomAcheteur]
    );

    // Créer l'alerte vendeur sur la même connexion que la commande.
    // Le SAVEPOINT permet de conserver la commande même si l'alerte échoue.
    await client.query("SAVEPOINT notification_commande");
    try {
      const notificationResult = await client.query(
        `INSERT INTO notifications (utilisateur_id, type, titre, contenu, lien)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [vendeurId, "commande", "Nouvelle commande",
         (nomAcheteur || "Un acheteur") + " a commandé « " + produit.nom + " ». Total : " + total + " FCFA.",
         "#account"]
      );
      await client.query("RELEASE SAVEPOINT notification_commande");
      console.log("Notification nouvelle commande créée :", notificationResult.rows[0].id,
        "pour vendeur", vendeurId, "commande", commandeResult.rows[0].id);
    } catch (notificationError) {
      await client.query("ROLLBACK TO SAVEPOINT notification_commande");
      await client.query("RELEASE SAVEPOINT notification_commande");
      console.error("ÉCHEC notification nouvelle commande — vendeur:", vendeurId,
        "commande:", commandeResult.rows[0].id, "—", notificationError.message);
    }
    await client.query("COMMIT");
    return res.status(201).json({
      message: "Commande enregistrée. Paiement en espèces à la livraison.",
      commande: commandeResult.rows[0]
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Erreur création commande :", error.message);
    return res.status(500).json({ error: "Impossible d'enregistrer cette commande." });
  } finally {
    client.release();
  }
});

// L'acheteur consulte ses commandes ; le vendeur consulte celles reçues.
app.get("/api/orders", authentifier, async (req, res) => {
  if (!["acheteur", "vendeur"].includes(req.utilisateur.role)) {
    return res.status(403).json({ error: "Rôle non autorisé à consulter les commandes." });
  }
  try {
    let result;
    if (req.utilisateur.role === "vendeur") {
      result = await pool.query(
        `SELECT c.*, u.nom AS acheteur_compte_nom
         FROM commandes c
         JOIN utilisateurs u ON u.id = c.acheteur_id
         WHERE c.vendeur_id = $1 ORDER BY c.created_at DESC`,
        [req.utilisateur.id]
      );
    } else {
      result = await pool.query(
        `SELECT c.*, u.nom AS vendeur_nom, u.telephone AS vendeur_telephone,
                a.note AS avis_note, a.commentaire AS avis_commentaire
         FROM commandes c
         JOIN utilisateurs u ON u.id = c.vendeur_id
         LEFT JOIN avis_vendeurs a ON a.commande_id = c.id
         WHERE c.acheteur_id = $1 ORDER BY c.created_at DESC`,
        [req.utilisateur.id]
      );
    }
    return res.json({ commandes: result.rows, total: result.rows.length });
  } catch (error) {
    console.error("Erreur liste commandes :", error.message);
    return res.status(500).json({ error: "Impossible de charger les commandes." });
  }
});

// Un acheteur peut noter le vendeur uniquement après livraison, une seule fois par commande.
app.post("/api/orders/:id/review", authentifier, acheteurSeulement, async (req, res) => {
  const orderId = nombreValide(req.params.id);
  const note = Number(req.body.note);
  const commentaire = textePropre(req.body.commentaire);
  if (!orderId) return res.status(400).json({ error: "Identifiant de commande invalide." });
  if (!Number.isInteger(note) || note < 1 || note > 5) {
    return res.status(400).json({ error: "Choisis une note entre 1 et 5 étoiles." });
  }
  if (commentaire.length > 1000) {
    return res.status(400).json({ error: "Le commentaire ne doit pas dépasser 1 000 caractères." });
  }
  try {
    const commande = await pool.query(
      `SELECT id, vendeur_id, statut FROM commandes WHERE id = $1 AND acheteur_id = $2`,
      [orderId, req.utilisateur.id]
    );
    if (!commande.rows.length) return res.status(404).json({ error: "Commande introuvable." });
    if (commande.rows[0].statut !== "livree") {
      return res.status(409).json({ error: "Tu pourras noter le vendeur après la livraison." });
    }
    const result = await pool.query(
      `INSERT INTO avis_vendeurs (commande_id, acheteur_id, vendeur_id, note, commentaire)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, note, commentaire, created_at`,
      [orderId, req.utilisateur.id, commande.rows[0].vendeur_id, note, commentaire]
    );
    return res.status(201).json({ message: "Merci ! Ton avis a été enregistré.", avis: result.rows[0] });
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "Tu as déjà laissé un avis pour cette commande." });
    console.error("Erreur création avis vendeur :", error.message);
    return res.status(500).json({ error: "Impossible d'enregistrer ton avis." });
  }
});

// Le vendeur consulte les avis reçus et sa note moyenne.
app.get("/api/seller/reviews", authentifier, vendeurSeulement, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT a.id, a.note, a.commentaire, a.created_at, a.commande_id, u.nom AS acheteur_nom
       FROM avis_vendeurs a
       JOIN utilisateurs u ON u.id = a.acheteur_id
       WHERE a.vendeur_id = $1 ORDER BY a.created_at DESC`,
      [req.utilisateur.id]
    );
    const summary = await pool.query(
      `SELECT COALESCE(ROUND(AVG(note)::numeric, 1), 0) AS moyenne, COUNT(*)::int AS nombre
       FROM avis_vendeurs WHERE vendeur_id = $1`,
      [req.utilisateur.id]
    );
    return res.json({ avis: result.rows, moyenne: Number(summary.rows[0].moyenne), nombre: summary.rows[0].nombre });
  } catch (error) {
    console.error("Erreur lecture avis vendeur :", error.message);
    return res.status(500).json({ error: "Impossible de charger les avis." });
  }
});

// Seul le vendeur concerné peut confirmer, livrer ou annuler une commande.
app.patch("/api/orders/:id/status", authentifier, vendeurSeulement, async (req, res) => {
  const orderId = nombreValide(req.params.id);
  const statut = textePropre(req.body.statut).toLowerCase();
  const statutsAutorises = ["confirmee", "livree", "annulee"];
  if (!orderId) return res.status(400).json({ error: "Identifiant de commande invalide." });
  if (!statutsAutorises.includes(statut)) return res.status(400).json({ error: "Statut de commande invalide." });

  try {
    const actuelle = await pool.query(
      `SELECT id, statut, acheteur_id, produit_nom FROM commandes WHERE id = $1 AND vendeur_id = $2`,
      [orderId, req.utilisateur.id]
    );
    if (!actuelle.rows.length) {
      return res.status(404).json({ error: "Commande introuvable." });
    }

    const transitionsAutorisees = {
      en_attente: ["confirmee", "annulee"],
      confirmee: ["livree", "annulee"]
    };
    const ancienStatut = actuelle.rows[0].statut;
    if (!transitionsAutorisees[ancienStatut] || !transitionsAutorisees[ancienStatut].includes(statut)) {
      return res.status(409).json({ error: "Cette transition de statut n'est pas autorisée." });
    }

    const result = await pool.query(
      `UPDATE commandes SET statut = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND vendeur_id = $3 AND statut = $4
       RETURNING *`,
      [statut, orderId, req.utilisateur.id, ancienStatut]
    );
    if (!result.rows.length) {
      return res.status(409).json({ error: "La commande a changé entre-temps. Actualise la page." });
    }
    const statusLabels = { confirmee: "confirmée", livree: "livrée", annulee: "annulée" };
    await creerNotification(actuelle.rows[0].acheteur_id, "commande", "Commande " + statusLabels[statut],
      "Ta commande « " + actuelle.rows[0].produit_nom + " » a été " + statusLabels[statut] + ".", "#account");
    return res.json({ message: "Statut de la commande mis à jour.", commande: result.rows[0] });
  } catch (error) {
    console.error("Erreur statut commande :", error.message);
    return res.status(500).json({ error: "Impossible de modifier cette commande." });
  }
});

// L'acheteur peut annuler uniquement une commande encore en attente.
app.patch("/api/orders/:id/cancel", authentifier, acheteurSeulement, async (req, res) => {
  const orderId = nombreValide(req.params.id);
  if (!orderId) return res.status(400).json({ error: "Identifiant de commande invalide." });
  try {
    const result = await pool.query(
      `UPDATE commandes SET statut = 'annulee', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND acheteur_id = $2 AND statut = 'en_attente'
       RETURNING *`,
      [orderId, req.utilisateur.id]
    );
    if (!result.rows.length) return res.status(409).json({ error: "Cette commande ne peut plus être annulée." });
    await creerNotification(result.rows[0].vendeur_id, "commande", "Commande annulée",
      "L'acheteur a annulé la commande « " + result.rows[0].produit_nom + " ».", "#account");
    return res.json({ message: "Commande annulée.", commande: result.rows[0] });
  } catch (error) {
    console.error("Erreur annulation commande :", error.message);
    return res.status(500).json({ error: "Impossible d'annuler cette commande." });
  }
});

// =====================================
// 20. GESTION DES ERREURS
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
// 21. SITE WEB
// =====================================

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// =====================================
// 22. DÉMARRAGE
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
