import dns from "node:dns/promises";
import crypto from "node:crypto";

/* Public website crawler for the knowledge synchronisation system.

   Everything here treats the remote website as untrusted reference material:
   - only http(s) URLs on the configured website's own host (and its www
     variant) are ever fetched, so a link can never pivot to another domain;
   - the hostname is resolved and every address checked before a request, so a
     domain that points at a private network address (SSRF) is refused;
   - redirects are followed manually and re-validated, up to three hops;
   - responses are capped in size and time, and only text/html, XML and plain
     text are read;
   - HTML is converted to text, never executed, and no script, style or
     embedded frame content is kept. */

export const CRAWLER_USER_AGENT =
  "SBDKnowledgeSyncBot/1.0 (+https://sbdaisolutions.onrender.com)";

export const MAX_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_TEXT_CHARS = 60000;
export const REQUEST_TIMEOUT_MS = 12000;
export const MAX_PAGES_PER_RUN = 40;
export const MAX_REDIRECTS = 3;

const PRIVATE_V4 = [
  [/^0\./, "this-network"],
  [/^10\./, "private"],
  [/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./, "carrier-grade NAT"],
  [/^127\./, "loopback"],
  [/^169\.254\./, "link-local"],
  [/^172\.(1[6-9]|2\d|3[0-1])\./, "private"],
  [/^192\.0\.0\./, "IETF protocol"],
  [/^192\.168\./, "private"],
  [/^198\.1[89]\./, "benchmark"],
  [/^22[4-9]\./, "multicast"],
  [/^2[3-5]\d\./, "reserved"],
];

export function isPrivateAddress(address) {
  const raw = String(address || "").trim().toLowerCase();
  if (!raw) return true;
  const v4 = raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) {
    return PRIVATE_V4.some(([pattern]) => pattern.test(v4)) || /^255\./.test(v4);
  }
  if (raw === "::1" || raw === "::" || raw === "0:0:0:0:0:0:0:1") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(raw)) return true; // unique local fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(raw)) return true; // link-local fe80::/10
  return false;
}

const LOCAL_HOSTNAMES = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.localdomain)$/i;

/* URL validation that does not need the network: catches credentials in the
   URL, non-web protocols, localhost names, IP literals and junk characters. */
export function validateUrlShape(value, { allowPrivate = false } = {}) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    const error = new Error("That website address is not a valid URL.");
    error.code = "INVALID_URL";
    throw error;
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    const error = new Error("Only http and https website addresses can be synchronised.");
    error.code = "INVALID_URL";
    throw error;
  }
  if (url.username || url.password) {
    const error = new Error("A website address cannot contain a username or password.");
    error.code = "INVALID_URL";
    throw error;
  }
  const host = url.hostname.toLowerCase();
  if (!allowPrivate) {
    if (LOCAL_HOSTNAMES.test(host)) {
      const error = new Error("Private and local network addresses cannot be crawled.");
      error.code = "BLOCKED_HOST";
      throw error;
    }
    if (isPrivateAddress(host)) {
      const error = new Error("Private and local network addresses cannot be crawled.");
      error.code = "BLOCKED_HOST";
      throw error;
    }
  }
  return url;
}

/* Resolve once per hostname per run and refuse private/mixed answers. A host
   that resolves to both a public and a private address is treated as unsafe. */
export async function assertHostIsPublic(hostname, { allowPrivate = false, cache = new Map() } = {}) {
  if (allowPrivate) return true;
  if (cache.has(hostname)) {
    const cached = cache.get(hostname);
    if (cached) throw cached;
    return true;
  }
  if (isPrivateAddress(hostname) || LOCAL_HOSTNAMES.test(hostname)) {
    const error = new Error("Private and local network addresses cannot be crawled.");
    error.code = "BLOCKED_HOST";
    cache.set(hostname, error);
    throw error;
  }
  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!records.length) throw new Error("empty lookup");
    const unsafe = records.find((record) => isPrivateAddress(record.address));
    if (unsafe) {
      const error = new Error("That website resolves to a private network address and cannot be crawled.");
      error.code = "BLOCKED_HOST";
      cache.set(hostname, error);
      throw error;
    }
    cache.set(hostname, null);
    return true;
  } catch (error) {
    if (error.code === "BLOCKED_HOST") throw error;
    const wrapped = new Error("That website address could not be resolved.");
    wrapped.code = "HOST_UNREACHABLE";
    cache.set(hostname, wrapped);
    throw wrapped;
  }
}

function sameSite(a, b) {
  const strip = (host) => String(host || "").toLowerCase().replace(/^www\./, "");
  return strip(a) === strip(b);
}

async function readCapped(response, limit) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      chunks.push(value.subarray(0, Math.max(0, limit - (size - value.byteLength))));
      try {
        await reader.cancel();
      } catch {
        /* the connection is already closing */
      }
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

/* Fetch one page with redirects validated hop by hop. Returns the body plus
   the final URL so relative links resolve against the page that answered. */
export async function fetchText(rawUrl, { rootHost, allowPrivate = false, dnsCache = new Map(), accept, maxBytes = MAX_HTML_BYTES } = {}) {
  let current = validateUrlShape(rawUrl, { allowPrivate });
  if (rootHost && !sameSite(current.hostname, rootHost)) {
    const error = new Error("Links to other websites are not followed.");
    error.code = "OFF_SITE";
    throw error;
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertHostIsPublic(current.hostname, { allowPrivate, cache: dnsCache });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response;
    try {
      response = await fetch(current, {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": CRAWLER_USER_AGENT,
          accept: accept || "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
          "accept-language": "en",
        },
      });
    } catch (error) {
      clearTimeout(timer);
      const wrapped = new Error(
        controller.signal.aborted
          ? "The website did not answer in time."
          : "The website could not be reached."
      );
      wrapped.code = controller.signal.aborted ? "TIMEOUT" : "FETCH_FAILED";
      wrapped.cause = error;
      throw wrapped;
    }
    clearTimeout(timer);

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) {
        const error = new Error("The website sent an empty redirect.");
        error.code = "BAD_REDIRECT";
        throw error;
      }
      const next = validateUrlShape(new URL(location, current).href, { allowPrivate });
      if (!sameSite(next.hostname, current.hostname)) {
        const error = new Error("The website redirected to a different domain, so it was not followed.");
        error.code = "OFF_SITE_REDIRECT";
        throw error;
      }
      current = next;
      continue;
    }

    const type = String(response.headers.get("content-type") || "").toLowerCase();
    if (type && !/text\/html|application\/xhtml|text\/plain|application\/xml|text\/xml|\+xml/.test(type)) {
      const error = new Error("That page is not readable text.");
      error.code = "UNSUPPORTED_TYPE";
      throw error;
    }

    const body = await readCapped(response, maxBytes);
    return {
      url: current.href,
      status: response.status,
      contentType: type,
      lastModified: response.headers.get("last-modified") || "",
      body,
    };
  }

  const error = new Error("The website redirected too many times.");
  error.code = "TOO_MANY_REDIRECTS";
  throw error;
}

/* ---------- URL normalisation ---------- */

const TRACKING_PARAMS = /^(utm_|ga_|gclid|fbclid|msclkid|mc_|ref|referrer|source|igshid|yclid|_hs|vero_|wickedid|oly_)/i;
const SKIP_EXTENSIONS =
  /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|css|js|mjs|json|xml|txt|pdf|zip|rar|7z|docx?|xlsx?|pptx?|mp3|mp4|webm|mov|avi|woff2?|ttf|otf|eot|map)$/i;

/* A crawl-able internal URL: same host, no credentials, no hash, no tracking
   parameters, no files. A page that genuinely needs a query string is left
   alone so the crawler cannot wander into search, filters or checkout. */
export function normaliseCrawlUrl(value, { base, rootHost } = {}) {
  let url;
  try {
    url = new URL(String(value || "").trim(), base);
  } catch {
    return "";
  }
  if (!["http:", "https:"].includes(url.protocol)) return "";
  if (!sameSite(url.hostname, rootHost || url.hostname)) return "";
  url.hash = "";
  const kept = [...url.searchParams.entries()].filter(([key]) => !TRACKING_PARAMS.test(key));
  if (kept.length) return "";
  url.search = "";
  /* Always use the configured host so www and apex links become one page. */
  const host = rootHost || url.hostname;
  url.hostname = host;
  if (url.protocol === "http:" && !allowHttpPort(url)) url.protocol = "https:";
  url.username = "";
  url.password = "";
  if (SKIP_EXTENSIONS.test(url.pathname)) return "";
  const path = url.pathname.replace(/\/{2,}/g, "/");
  url.pathname = path === "" ? "/" : path;
  return url.href;
}

function allowHttpPort(url) {
  /* Keep an explicitly configured port (local testing, staging). */
  return Boolean(url.port) && url.port !== "80";
}

export const PAGE_CATEGORIES = [
  "home",
  "about",
  "services",
  "products",
  "pricing",
  "contact",
  "faq",
  "policy",
  "documentation",
  "projects",
  "other",
];

export function classifyPage(url, title = "") {
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return "/";
    }
  })();
  const haystack = `${path} ${String(title).toLowerCase()}`;
  if (path === "/" || path === "/index.html") return "home";
  if (/faq|frequently-asked|questions/.test(haystack)) return "faq";
  if (/pricing|plans|packages|rates/.test(haystack)) return "pricing";
  if (/privacy|terms|refund|policy|policies|cookie|legal|disclaimer/.test(haystack)) return "policy";
  if (/docs|documentation|guide|help|knowledge|manual/.test(haystack)) return "documentation";
  if (/contact|support|reach-us|get-in-touch/.test(haystack)) return "contact";
  if (/product|shop|store|catalog/.test(haystack)) return "products";
  if (/service|solution|what-we-do|offerings/.test(haystack)) return "services";
  if (/about|company|team|who-we-are|mission/.test(haystack)) return "about";
  if (/project|portfolio|case-stud|work/.test(haystack)) return "projects";
  return "other";
}

export function categoryLabel(category) {
  const labels = {
    home: "Homepage",
    about: "About",
    services: "Services",
    products: "Products",
    pricing: "Pricing",
    contact: "Contact",
    faq: "FAQ",
    policy: "Policies",
    documentation: "Documentation",
    projects: "Projects",
    other: "Other",
  };
  return labels[category] || "Other";
}

/* ---------- HTML extraction ---------- */

const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
  reg: "®",
  trade: "™",
  pound: "£",
  euro: "€",
  cent: "¢",
};

export function decodeEntities(text) {
  return String(text || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
    const key = entity.toLowerCase();
    if (key.startsWith("#x")) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (key.startsWith("#")) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[key] ?? match;
  });
}

function stripBetween(html, startPattern, endPattern) {
  let output = html;
  let guard = 0;
  while (guard < 50) {
    const start = output.search(startPattern);
    if (start < 0) break;
    const rest = output.slice(start);
    const end = rest.search(endPattern);
    if (end < 0) {
      output = output.slice(0, start);
      break;
    }
    output = output.slice(0, start) + " " + rest.slice(end).replace(/^[^>]*>/, " ");
    guard += 1;
  }
  return output;
}

function htmlToText(html) {
  let body = String(html || "");
  body = body.replace(/<!--[\s\S]*?-->/g, " ");
  body = stripBetween(body, /<script\b/i, /<\/script\s*>/i);
  body = stripBetween(body, /<style\b/i, /<\/style\s*>/i);
  body = stripBetween(body, /<noscript\b/i, /<\/noscript\s*>/i);
  body = stripBetween(body, /<template\b/i, /<\/template\s*>/i);
  body = stripBetween(body, /<svg\b/i, /<\/svg\s*>/i);
  body = stripBetween(body, /<iframe\b/i, /<\/iframe\s*>/i);

  /* Prefer the semantic main region when the page has one; header and footer
     navigation text is kept only as a fallback so menus do not dominate. */
  const main = body.match(/<main\b[^>]*>([\s\S]*?)<\/main\s*>/i);
  let region = main ? main[1] : body;
  if (!main) {
    const article = body.match(/<article\b[^>]*>([\s\S]*?)<\/article\s*>/i);
    if (article && article[1].length > 400) region = article[1];
  }

  return decodeEntities(
    region
      .replace(/<(h[1-6])\b[^>]*>/gi, "\n\n")
      .replace(/<\/(h[1-6])\s*>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "\n• ")
      .replace(/<\/(p|div|section|article|header|footer|tr|dd|dt|blockquote|figcaption|table|ul|ol|dl|form|fieldset|nav|aside)\s*>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractPage(html, pageUrl) {
  const source = String(html || "");
  const titleTag = source.match(/<title[^>]*>([\s\S]*?)<\/title\s*>/i);
  const title = titleTag ? decodeEntities(titleTag[1]).replace(/\s+/g, " ").trim() : "";

  const description =
    (source.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) ||
      source.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i) || [])[1] || "";

  const robots =
    (source.match(/<meta[^>]+name=["']robots["'][^>]+content=["']([^"']*)["']/i) || [])[1] || "";
  const canonical =
    (source.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']*)["']/i) || [])[1] || "";

  const withoutHead = source.replace(/<head\b[\s\S]*?<\/head\s*>/i, " ");
  const headings = [...withoutHead.matchAll(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)]
    .map((match) => decodeEntities(match[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim())
    .filter((text) => text.length > 1)
    .slice(0, 40);

  const text = htmlToText(withoutHead);

  const links = [...source.matchAll(/<a\b[^>]*href=["']([^"'#]+)["']/gi)].map((match) =>
    decodeEntities(match[1])
  );

  return {
    url: pageUrl,
    title,
    description: decodeEntities(description).trim(),
    headings,
    text: text.slice(0, MAX_TEXT_CHARS),
    characters: text.replace(/\s/g, "").length,
    noindex: /noindex|nofollow/i.test(robots),
    canonical,
    links,
  };
}

export function contentHash(text, title = "") {
  const normalised = `${String(title || "").trim().toLowerCase()}\n${String(text || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()}`;
  return crypto.createHash("sha256").update(normalised).digest("hex");
}

/* Minimal robots.txt support: longest matching rule wins for our user agent,
   falling back to the * group. This is deliberately conservative. */
export function parseRobots(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter(Boolean);
  if (!lines.length || /<html|<body|<div/i.test(text)) return { rules: [], sitemaps: [], valid: false };

  const groups = [];
  let current = null;
  let lastWasAgent = false;

  for (const line of lines) {
    const [rawKey, ...rest] = line.split(":");
    const key = rawKey.trim().toLowerCase();
    const value = rest.join(":").trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === "allow" || key === "disallow") {
      current.rules.push({ type: key, path: value });
    }
  }

  const sitemaps = lines
    .filter((line) => /^sitemap\s*:/i.test(line))
    .map((line) => line.split(":").slice(1).join(":").trim())
    .filter(Boolean);

  const us = groups.filter((group) =>
    group.agents.some((agent) => agent !== "*" && CRAWLER_USER_AGENT.toLowerCase().includes(agent))
  );
  const chosen = us.length ? us : groups.filter((group) => group.agents.includes("*"));
  const rules = chosen.flatMap((group) => group.rules).filter((rule) => rule.path);
  return { rules, sitemaps, valid: true };
}

export function robotsAllows(rules, path) {
  if (!rules?.length) return true;
  const target = String(path || "/");
  const matches = rules
    .map((rule) => {
      const pattern = rule.path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$");
      const anchored = pattern.endsWith("$");
      const regex = new RegExp(`^${anchored ? pattern.slice(0, -1) : pattern}`);
      return { type: rule.type, length: rule.path.length, match: regex.test(target) };
    })
    .filter((entry) => entry.match);
  if (!matches.length) return true;
  matches.sort((a, b) => b.length - a.length);
  return matches[0].type === "allow";
}

export function parseSitemap(xml) {
  const text = String(xml || "");
  if (!/<urlset|<sitemapindex/i.test(text)) return { urls: [], sitemaps: [], valid: false };
  const locs = [...text.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/gi)].map((match) =>
    decodeEntities(match[1]).trim()
  );
  if (/<sitemapindex/i.test(text)) return { urls: [], sitemaps: locs, valid: true };
  return { urls: locs, sitemaps: [], valid: true };
}

/* A React/Vue SPA shell has an empty mount node and almost no text. It is not
   an error — it is reported so the dashboard can explain why a page had no
   readable content instead of silently indexing nothing. */
export function looksLikeAppShell(page) {
  return page.characters < 200 && /<div[^>]+id=["'](root|app)["'][^>]*>\s*<\/div>/i.test(page.html || "");
}

export const INTERNAL_SKIP_PATHS =
  /^\/(dashboard|admin|login|register|logout|forgot-password|reset-password|verify-email|account|checkout|cart|payment|billing|settings|api|widget\.js|assets)\b/i;
