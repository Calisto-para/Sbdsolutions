/* After `vite build`, publish the single-page app shell:
   - dist/index.html is the React entry for every clean route
   - legacy .html paths get the same shell, so old links still boot the app
   - the same files are mirrored to the repo root, which a static host serves */
import fs from "node:fs";
import path from "node:path";

const DIST = path.resolve("src/dist");
const PUBLIC_DIST = path.resolve("dist");
const ROOT = process.cwd();

const LEGACY_PAGES = [
  "services",
  "pricing",
  "projects",
  "about",
  "who-we-help",
  "contact",
  "start-a-project",
  "register",
  "login",
  "forgot-password",
  "reset-password",
  "verify-email",
  "dashboard",
];

const source = path.join(DIST, "index.html");
if (!fs.existsSync(source)) {
  console.error("src/dist/index.html is missing — did the Vite build run?");
  process.exit(1);
}

const shell = fs.readFileSync(source, "utf8");
for (const page of LEGACY_PAGES) {
  fs.writeFileSync(path.join(DIST, `${page}.html`), shell);
}

// Also copy to the public dist/ folder (used by the server)
fs.rmSync(PUBLIC_DIST, { recursive: true, force: true });
fs.mkdirSync(PUBLIC_DIST, { recursive: true });
fs.writeFileSync(path.join(PUBLIC_DIST, "index.html"), shell);
for (const page of LEGACY_PAGES) {
  fs.writeFileSync(path.join(PUBLIC_DIST, `${page}.html`), shell);
}
fs.cpSync(path.join(DIST, "assets"), path.join(PUBLIC_DIST, "assets"), { recursive: true });

/* Copy the brand artwork into dist/ so the Node server can serve it from
   /brand/*. The server's express.static(WEB_ROOT) uses dist/ as WEB_ROOT,
   and the React app references /brand/sbd-solutions-logo.png et al. */
const BRAND_SRC = path.join(ROOT, "public", "brand");
const BRAND_DEST = path.join(PUBLIC_DIST, "brand");
if (fs.existsSync(BRAND_SRC)) {
  fs.rmSync(BRAND_DEST, { recursive: true, force: true });
  fs.cpSync(BRAND_SRC, BRAND_DEST, { recursive: true });
}

/* Installability and push need the manifest, the service worker and the icons
   next to the app shell. Vite copies them into src/dist, but this publisher
   used to copy only the HTML and compiled assets, so a production server
   answered /manifest.webmanifest and /firebase-messaging-sw.js with the app
   shell HTML. Copy them explicitly to both published locations. */
const PWA_FILES = [
  "manifest.webmanifest",
  "firebase-messaging-sw.js",
  "offline.html",
  "pwa-192.png",
  "pwa-512.png",
  "pwa-maskable-512.png",
  "favicon-32.png",
  "favicon-64.png",
  "apple-touch-icon.png",
  "sbd-solutions-icon.png",
];
for (const file of PWA_FILES) {
  const from = path.join(ROOT, "public", file);
  if (!fs.existsSync(from)) continue;
  fs.copyFileSync(from, path.join(PUBLIC_DIST, file));
  fs.copyFileSync(from, path.join(ROOT, file));
}

/* Mirror to the repository root for hosts that publish it without a build. */
const published = ["index.html", ...fs.readdirSync(DIST).filter((file) => file.endsWith(".html"))];
fs.rmSync(path.join(ROOT, "assets"), { recursive: true, force: true });
fs.cpSync(path.join(DIST, "assets"), path.join(ROOT, "assets"), { recursive: true });
for (const file of new Set(published)) {
  fs.copyFileSync(path.join(DIST, file), path.join(ROOT, file));
}
for (const file of fs.readdirSync(DIST).filter((name) => name.endsWith(".html"))) {
  fs.copyFileSync(path.join(DIST, file), path.join(ROOT, file));
}
/* Root-level files from public/ (icons) need mirroring too. */
for (const file of ["sbd-solutions-icon.png"]) {
  if (fs.existsSync(path.join(DIST, file))) {
    fs.copyFileSync(path.join(DIST, file), path.join(ROOT, file));
  }
}

console.log(`published SPA shell + ${LEGACY_PAGES.length} legacy aliases to src/dist/ and the repo root`);
