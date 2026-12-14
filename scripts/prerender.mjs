/* Publish server-readable HTML for every public marketing page, plus a real
   sitemap.xml and robots.txt.

   Why this exists: the site shipped as a single-page app whose HTML was an
   empty mount node. Browsers ran JavaScript and saw the content, but the
   website knowledge synchroniser (and search engines) read the HTML and found
   nothing. This script renders the same React pages to HTML at build time and
   writes the result next to the SPA shell, so the text is genuinely served.

   Run after `vite build` and `scripts/build-spa.mjs`:
     vite build --ssr src/prerender.jsx --outDir .prerender
     node scripts/prerender.mjs */
import fs from "node:fs";
import path from "node:path";
/* The same metadata module the client uses, so prerendered titles and
   descriptions can never drift from what the app sets at runtime. */
import { metaFor } from "../src/meta.js";

const DIST = path.resolve("dist");
const ROOT = process.cwd();
const SITE_URL = String(process.env.APP_URL || "https://sbdaisolutions.onrender.com").replace(/\/+$/, "");

const escapeHtml = (value) =>
  String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const shellPath = path.join(DIST, "index.html");
if (!fs.existsSync(shellPath)) {
  console.error("[prerender] dist/index.html is missing — run the client build first.");
  process.exit(1);
}

/* The SSR build is configured with root: "src" (vite.config.js), so Vite writes
   the SSR bundle under src/.prerender/ relative to the repository root. The
   build script passes --ssr prerender.jsx --outDir .prerender, and Vite resolves
   the entry relative to root and writes the output relative to root, so the
   result is always src/.prerender/prerender.js from the repo root. */
const entryPath = path.join(ROOT, "src", ".prerender", "prerender.js");
if (!fs.existsSync(entryPath)) {
  console.error("[prerender] src/.prerender/prerender.js is missing — run the SSR build first.");
  process.exit(1);
}

const { render, PUBLIC_ROUTES } = await import(`file://${entryPath}`);
const shell = fs.readFileSync(shellPath, "utf8");

/* Keep an unfilled copy of the shell for client-side routing. Without it, the
   catch-all route would serve the prerendered homepage for a mistyped URL, and
   a visitor would see the homepage for a moment before the app renders. */
fs.writeFileSync(path.join(DIST, "app-shell.html"), shell);
fs.writeFileSync(path.join(ROOT, "app-shell.html"), shell);

if (!/<div id="root">\s*<\/div>/.test(shell)) {
  console.error("[prerender] the app shell has no empty #root container to fill.");
  process.exit(1);
}

let rendered = 0;
for (const route of PUBLIC_ROUTES) {
  let markup = "";
  try {
    markup = render(route.path);
  } catch (error) {
    console.error(`[prerender] ${route.path} failed: ${error.message}`);
    process.exit(1);
  }
  if (markup.replace(/<[^>]+>/g, "").trim().length < 200) {
    console.error(`[prerender] ${route.path} rendered almost no text — refusing to publish an empty page.`);
    process.exit(1);
  }

  const meta = metaFor(route.path);
  const canonical = `${SITE_URL}${route.path === "/" ? "/" : route.path}`;
  let html = shell
    .replace(/<div id="root">\s*<\/div>/, `<div id="root">${markup}</div>`)
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(meta.title)}</title>`)
    .replace(
      /(<meta\s+name="description"\s+content=")[^"]*(")/,
      `$1${escapeHtml(meta.description)}$2`
    )
    .replace(/<link rel="canonical" href="[^"]*"/, `<link rel="canonical" href="${canonical}"`);

  fs.writeFileSync(path.join(DIST, route.file), html);
  fs.writeFileSync(path.join(ROOT, route.file), html);
  rendered += 1;
}

/* Routes that moved. The old address must keep working for existing links,
   bookmarks and search results, so it is published as a small redirect page.
   The Node server also answers these paths with a 301 (server/index.js), so a
   visitor never lands on a 404. */
const REDIRECT_ROUTES = [
  {
    path: "/subscription-policy",
    file: "subscription-policy.html",
    to: "/billing-policy",
    label: "Subscription, Billing, Refund and Cancellation Policy",
  },
];

for (const redirect of REDIRECT_ROUTES) {
  const target = `${SITE_URL}${redirect.to}`;
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>This page has moved | SBD Solutions</title>
<meta name="robots" content="noindex, follow">
<link rel="canonical" href="${escapeHtml(target)}">
<meta http-equiv="refresh" content="0; url=${escapeHtml(redirect.to)}">
<script>window.location.replace(${JSON.stringify(redirect.to)} + window.location.hash);</script>
</head>
<body>
<p>This page has moved to <a href="${escapeHtml(redirect.to)}">${escapeHtml(redirect.label)}</a>.</p>
</body>
</html>
`;
  fs.writeFileSync(path.join(DIST, redirect.file), html);
  fs.writeFileSync(path.join(ROOT, redirect.file), html);
}

/* The sitemap lists the canonical public routes only: legacy .html aliases
   resolve to the same pages and must not be indexed twice. Redirect routes
   are absent on purpose: their target carries the canonical address. */

const sitemapEntries = PUBLIC_ROUTES.map(
  (route) =>
    `  <url>\n    <loc>${escapeHtml(`${SITE_URL}${route.path === "/" ? "/" : route.path}`)}</loc>\n    <changefreq>weekly</changefreq>\n    <priority>${route.path === "/" ? "1.0" : "0.8"}</priority>\n  </url>`
).join("\n");

const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${sitemapEntries}\n</urlset>\n`;

const robots = [
  "User-agent: *",
  "Allow: /",
  "Disallow: /admin",
  "Disallow: /dashboard",
  "Disallow: /api/",
  "Disallow: /widget.js",
  "",
  `Sitemap: ${SITE_URL}/sitemap.xml`,
  "",
].join("\n");

for (const target of [DIST, ROOT]) {
  fs.writeFileSync(path.join(target, "sitemap.xml"), sitemap);
  fs.writeFileSync(path.join(target, "robots.txt"), robots);
}

console.log(`[prerender] published readable HTML for ${rendered} public pages, sitemap.xml and robots.txt`);
