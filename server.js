
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

app.use(express.static(path.join(__dirname, "public")));

app.get("/api/health", (req, res) => {
  res.json({
    service: "DIAAY-MA",
    status: "online",
    message: "Bienvenue sur la marketplace du Sénégal 🇸🇳"
  });
});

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

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`DIAAY-MA démarré sur le port ${PORT}`);
});
