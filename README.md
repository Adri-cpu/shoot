# shoot

Application web minimaliste (PWA) de recensement personnel de tournages, rôles, photos BTS et produits finaux récupérés, optimisée pour **iPhone, iPad et Mac**, avec **mode clair / sombre automatique** et **synchronisation confidentielle via GitHub Gist secret**.

## Contenu du dépôt

- `index.html`, `styles.css`, `app.js`, `github-sync.js` — Application complète autonome (démarre vierge, aucune donnée personnelle dans le code).
- `manifest.json` & `sw.js` — Manifeste Web App et mode hors-ligne.
- `apple-touch-icon.png` — Icône iOS / iPadOS plein cadre opaque (`180×180` PNG RGB sans canal alpha).
- `icon-192.png` & `icon-512.png` — Icônes squircle (`192×192` et `512×512` PNG) pour Mac et navigateurs.
- `icon-maskable-512.png` & `icon.png` — Icônes plein cadre (`512×512` PNG RGB).
- `favicon.svg` & `favicon-32.png` — Favicons vectoriel et PNG.

## Déploiement sur GitHub Pages

1. Crée un nouveau repository sur GitHub (ex. `shoot`) et importe tous les fichiers de ce dossier à la racine du dépôt.
2. Active **Settings → Pages → Deploy from a branch → `main` / `(root)`**.
3. Ouvre l'URL GitHub Pages, clique sur l'engrenage **Réglages** en haut à droite, colle ton **Token GitHub** (ayant la permission `gist`), puis importe si besoin ton fichier d'historique `.json` depuis **Réglages → Données → Importer JSON**.
