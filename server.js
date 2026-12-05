
const express = require("express");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const cloudinary = require("cloudinary").v2;
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: false
});

pool.on("error", (err) => {
  console.error("Erreur PostgreSQL :", err.message);
});

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const cloudinaryDisponible = Boolean(
  process.env.CLOUDINARY_CLOUD_NAME &&
  process.env.CLOUDINARY_API_KEY &&
  process.env.CLOUDINARY_API_SECRET
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype || !file.mimetype.startsWith("image/")) {
      return cb(new Error("Le fichier doit être une image."));
    }
    cb(null, true);
  }
});

function envoyerPhotoCloudinary(buffer) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: "diaay-ma/produits",
        resource_type: "image"
      },
      (error, result) => {
        if (error) return reject(error);
        if (!result || !result.secure_url) {
          return reject(new Error("Aucun lien image retourné."));
        }
        resolve(result.secure_url);
      }
    );

    stream.end(buffer);
  });
}

function texte(valeur) {
  return typeof valeur === "string" ? valeur.trim() : "";
}

function authentifier(req, res, next) {
  const authorization = req.headers.authorization || "";

  if (!authorization.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "Connecte-toi pour continuer."
    });
  }

  try {
    const token = authorization.slice(7);
    req.utilisateur = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch (error) {
    return res.status(401).json({
      error: "Session expirée. Reconnecte-toi."
    });
  }
}

function vendeurSeulement(req, res, next) {
  if (!req.utilisateur || req.utilisateur.role !== "vendeur") {
    return res.status(403).json({
      error: "Seuls les comptes vendeurs peuvent publier une annonce."
    });
  }

  next();
}

function urlImageValide(valeur) {
  if (!valeur) return null;

  try {
    const url = new URL(valeur);

    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }

    return url.toString();
  } catch {
    return null;
  }
}

async function initialiserBaseDeDonnees() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS utilisateurs (
      id SERIAL PRIMARY KEY,
      nom VARCHAR(120) NOT NULL,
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
      nom VARCHAR(180) NOT NULL,
      description TEXT,
      prix NUMERIC(14, 2) NOT NULL,
      categorie VARCHAR(100) NOT NULL,
      telephone_vendeur VARCHAR(30) NOT NULL,
      image_url TEXT,
      utilisateur_id INTEGER
        REFERENCES utilisateurs(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS utilisateur_id INTEGER
    REFERENCES utilisateurs(id) ON DELETE SET NULL
  `);

  await pool.query(`
    ALTER TABLE produits
    ADD COLUMN IF NOT EXISTS image_url TEXT
  `);
}

app.get("/api/health", async (req, res) => {
  let database = "indisponible";

  try {
    await pool.query("SELECT 1");
    database = "connecté";
  } catch (error) {
    console.error("Vérification PostgreSQL :", error.message);
  }

  res.status(database === "connecté" ? 200 : 503).json({
    service: "DIAAY-MA",
    status: database === "connecté" ? "en ligne" : "attention",
    database,
    imageStorage: cloudinaryDisponible
      ? "configuration présente"
      : "non configuré",
    accounts: "activés",
    message: "Bienvenue sur la marketplace du Sénégal 🇸🇳"
  });
});

app.get("/api/categories", (req, res) => {
  res.json([
    "Téléphones et tablettes",
    "Informatique",
    "Électronique",
    "Maison et meubles",
    "Vêtements et chaussures",
    "Véhicules",
    "Immobilier",
    "Électroménager",
    "Beauté et santé",
    "Sports et loisirs",
    "Autres"
  ]);
});

app.get("/api/products", async (req, res) => {
  try {
    const recherche = texte(req.query.search);
    const categorie = texte(req.query.categorie);

    let sql = "SELECT * FROM produits";
    const conditions = [];
    const valeurs = [];

    if (recherche) {
      valeurs.push("%" + recherche + "%");
      conditions.push(
        "(nom ILIKE $" + valeurs.length +
        " OR description ILIKE $" + valeurs.length + ")"
      );
    }

    if (categorie && categorie !== "Toutes") {
      valeurs.push(categorie);
      conditions.push("categorie = $" + valeurs.length);
    }

    if (conditions.length) {
      sql += " WHERE " + conditions.join(" AND ");
    }

    sql += " ORDER BY created_at DESC";

    const resultat = await pool.query(sql, valeurs);
    res.json(resultat.rows);
  } catch (error) {
    console.error("Chargement des annonces :", error.message);
    res.status(500).json({
      error: "Impossible de charger les annonces pour le moment."
    });
  }
});

app.post(
  "/api/products",
  authentifier,
  vendeurSeulement,
  upload.single("photo"),
  async (req, res) => {
    const nom = texte(req.body.nom);
    const description = texte(req.body.description);
    const categorie = texte(req.body.categorie);
    const prix = Number(
      String(req.body.prix || "").replace(",", ".")
    );

    const telephoneVendeur = req.utilisateur.telephone;
    let imageFinale = urlImageValide(texte(req.body.image_url));
    let avertissement = null;

    if (!nom || !categorie || !Number.isFinite(prix) || prix <= 0) {
      return res.status(400).json({
        error: "Remplis le nom, le prix et la catégorie correctement."
      });
    }

    if (
      nom.length > 180 ||
      categorie.length > 100 ||
      description.length > 10000
    ) {
      return res.status(400).json({
        error: "Un des champs est trop long."
      });
    }

    // Si Cloudinary échoue, on continue sans photo.
    if (req.file) {
      if (!cloudinaryDisponible) {
        avertissement =
          "Annonce publiée sans photo : le service photo n'est pas configuré.";
      } else {
        try {
          imageFinale = await envoyerPhotoCloudinary(req.file.buffer);
        } catch (error) {
          console.error("Échec Cloudinary :", error.message);
          avertissement =
            "Annonce publiée, mais la photo n'a pas pu être envoyée. Tu pourras la rajouter plus tard.";
        }
      }
    }

    try {
      const resultat = await pool.query(
        `INSERT INTO produits
        (nom, description, prix, categorie, telephone_vendeur,
         image_url, utilisateur_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING *`,
        [
          nom,
          description,
          prix,
          categorie,
          telephoneVendeur,
          imageFinale,
          req.utilisateur.id
        ]
      );

      return res.status(201).json({
        message: avertissement || "Annonce publiée avec succès.",
        warning: avertissement,
        product: resultat.rows[0]
      });
    } catch (error) {
      console.error("Enregistrement de l'annonce :", error.message);

      return res.status(500).json({
        error: "Le serveur n'a pas pu enregistrer cette annonce. Réessaie dans un instant."
      });
    }
  }
);

app.post("/api/auth/register", async (req, res) => {
  try {
    const nom = texte(req.body.nom);
    const telephone = texte(req.body.telephone);
    const motDePasse =
      typeof req.body.mot_de_passe === "string"
        ? req.body.mot_de_passe
        : "";
    const role = texte(req.body.role).toLowerCase();

    if (
      !nom ||
      !telephone ||
      motDePasse.length < 6 ||
      !["acheteur", "vendeur"].includes(role)
    ) {
      return res.status(400).json({
        error: "Vérifie ton nom, ton téléphone, ton mot de passe et ton type de compte."
      });
    }

    const hash = await bcrypt.hash(motDePasse, 12);

    const resultat = await pool.query(
      `INSERT INTO utilisateurs
       (nom, telephone, mot_de_passe, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, nom, telephone, role`,
      [nom, telephone, hash, role]
    );

    const utilisateur = resultat.rows[0];

    const token = jwt.sign(
      {
        id: utilisateur.id,
        nom: utilisateur.nom,
        telephone: utilisateur.telephone,
        role: utilisateur.role
      },
      process.env.JWT_SECRET,
      { expiresIn: "30d" }
    );

    res.status(201).json({
      message: "Compte créé avec succès.",
      token,
      user: utilisateur
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        error: "Ce numéro de téléphone possède déjà un compte."
      });
    }

    console.error("Création du compte :", error.message);
    res.status(500).json({
      error: "Impossible de créer le compte pour le moment."
    });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const telephone = texte(req.body.telephone);
    const motDePasse =
      typeof req.body.mot_de_passe === "string"
        ? req.body.mot_de_passe
        : "";

    const resultat = await pool.query(
      "SELECT * FROM utilisateurs WHERE telephone = $1",
      [telephone]
    );

    if (!resultat.rows.length) {
      return res.status(401).json({
        error: "Téléphone ou mot de passe incorrect."
      });
    }

    const compte = resultat.rows[0];
    const valide = await bcrypt.compare(
      motDePasse,
      compte.mot_de_passe
    );

    if (!valide) {
      return res.status(401).json({
        error: "Téléphone ou mot de passe incorrect."
      });
    }

    const utilisateur = {
      id: compte.id,
      nom: compte.nom,
      telephone: compte.telephone,
      role: compte.role
    };

    const token = jwt.sign(
      utilisateur,
      process.env.JWT_SECRET,
      { expiresIn: "30d" }
    );

    res.json({
      message: "Connexion réussie.",
      token,
      user: utilisateur
    });
  } catch (error) {
    console.error("Connexion :", error.message);
    res.status(500).json({
      error: "Impossible de se connecter pour le moment."
    });
  }
});

app.get("/api/auth/me", authentifier, async (req, res) => {
  try {
    const resultat = await pool.query(
      "SELECT id, nom, telephone, role FROM utilisateurs WHERE id = $1",
      [req.utilisateur.id]
    );

    if (!resultat.rows.length) {
      return res.status(404).json({
        error: "Compte introuvable."
      });
    }

    res.json({ user: resultat.rows[0] });
  } catch (error) {
    console.error("Lecture du compte :", error.message);
    res.status(500).json({
      error: "Impossible de charger le compte."
    });
  }
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.use((error, req, res, next) => {
  console.error("Erreur serveur :", error.message);

  if (
    error instanceof multer.MulterError &&
    error.code === "LIMIT_FILE_SIZE"
  ) {
    return res.status(400).json({
      error: "La photo est trop lourde. Choisis une image de 5 Mo maximum."
    });
  }

  if (error.message === "Le fichier doit être une image.") {
    return res.status(400).json({ error: error.message });
  }

  res.status(500).json({
    error: "Une erreur est survenue. Réessaie dans un instant."
  });
});

async function demarrerServeur() {
  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL est absente.");
    }

    if (!process.env.JWT_SECRET) {
      throw new Error("JWT_SECRET est absente.");
    }

    await initialiserBaseDeDonnees();

    app.listen(PORT, () => {
      console.log("DIAAY-MA API démarrée sur le port " + PORT);
    });
  } catch (error) {
    console.error("Démarrage impossible :", error.message);
    process.exit(1);
  }
}

demarrerServeur();
