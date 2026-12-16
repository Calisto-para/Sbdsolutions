/* Cookie consent banner checks.
 *
 * Proves the small notice stays small and safe:
 *   1. the versioned storage key saves and reads the accepted choice;
 *   2. blocked or missing localStorage never throws and still lets the page
 *      dismiss the banner;
 *   3. the banner has a role, label, Cookie Policy link and Accept button;
 *   4. it stays out of /admin, /dashboard and prerendered HTML;
 *   5. the Cookie Policy describes the banner choice accurately;
 *   6. the CSS is fixed, themed, focusable and motion-safe.
 *
 * Run after `npm run build`: node scripts/cookie-consent-check.mjs
 */
import fs from "node:fs";
import path from "node:path";
import {
  COOKIE_CONSENT_KEY,
  COOKIE_CONSENT_VALUE,
  hasCookieConsent,
  saveCookieConsent,
} from "../src/lib/cookieConsent.js";

const ROOT = process.cwd();
let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

/* 1. Versioned storage key */
const memory = new Map();
const storage = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, value),
};
check("storage key is versioned", /^sbd:cookie-consent:v\d+$/.test(COOKIE_CONSENT_KEY), COOKIE_CONSENT_KEY);
check("first visit has no saved choice", hasCookieConsent(storage) === false);
check("saving the choice succeeds", saveCookieConsent(storage) === true);
check("saved choice is accepted", storage.getItem(COOKIE_CONSENT_KEY) === COOKIE_CONSENT_VALUE);
check("later visits read the saved choice", hasCookieConsent(storage) === true);

/* 2. Storage failures never throw */
const blocked = {
  getItem() {
    throw new Error("blocked");
  },
  setItem() {
    throw new Error("blocked");
  },
};
let threw = false;
let blockedRead = null;
let blockedWrite = null;
try {
  blockedRead = hasCookieConsent(blocked);
  blockedWrite = saveCookieConsent(blocked);
} catch {
  threw = true;
}
check("blocked storage never throws", threw === false);
check("blocked storage reads as not accepted", blockedRead === false);
check("blocked storage reports the save did not persist", blockedWrite === false);
check("missing storage is safe", hasCookieConsent(null) === false && saveCookieConsent(null) === false);

/* 3. Banner markup and route exclusions */
const component = read("src/components/CookieConsent.jsx");
const app = read("src/App.jsx");
check("the app renders the banner", /import CookieConsent/.test(app) && /<CookieConsent \/>/.test(app));
check("the banner starts hidden for prerendered HTML", /useState\(false\)/.test(component));
check("the banner has a region role and label", /role="region"/.test(component) && /aria-label="Cookie notice"/.test(component));
check("the banner links to the Cookie Policy", /to="\/cookie-policy"/.test(component) && />\s*Cookie Policy\s*</.test(component));
check("the banner has an Accept button", /type="button"/.test(component) && />\s*Accept\s*</.test(component));
check("Accept saves the choice and hides the banner", /saveCookieConsent\(\)/.test(component) && /setVisible\(false\)/.test(component));
check("the banner is hidden in /admin and /dashboard", /"\/admin", "\/dashboard"/.test(component) && /isHiddenArea\(pathname\)/.test(component));
check("the banner uses the existing button classes", /className="btn btn--primary btn--sm cookie-consent__accept"/.test(component));

/* 4. Prerendered pages do not contain the banner */
const htmlFiles = fs.readdirSync(ROOT).filter((file) => file.endsWith(".html"));
const withBanner = htmlFiles.filter((file) => {
  const html = read(file);
  return html.includes('class="cookie-consent"') || html.includes("We use cookies only to keep people signed in");
});
check("no prerendered HTML contains the banner", withBanner.length === 0, withBanner.join(", "));

/* 5. Cookie Policy wording */
const policy = read("src/pages/legal/CookiePolicy.jsx");
check("the policy lists the banner storage key", policy.includes(COOKIE_CONSENT_KEY));
check("the policy no longer says there is no banner", !/We do not show a cookie banner/.test(policy));
check("the policy says accepting stores the choice", /Accepting stores your choice/.test(policy));
check("the policy still says no advertising or analytics cookies", /do not run advertising cookies, tracking pixels or third-party analytics/.test(policy));
check("the policy still says one essential cookie", /One essential cookie keeps you signed in/.test(policy));

/* 6. Styles */
const css = read("src/cookie-consent.css");
const dark = read("src/dark-mode.css");
check("the banner is fixed and does not change layout", /position:\s*fixed/.test(css) && !/position:\s*sticky/.test(css));
check("the banner uses site colour tokens", /var\(--brand-line/.test(css) && /var\(--brand-body/.test(css) && /var\(--brand-blue/.test(css));
check("the banner has a visible focus ring", /:focus-visible/.test(css) && /outline:\s*2px solid/.test(css));
check("the banner respects reduced motion", /prefers-reduced-motion:\s*reduce/.test(css) && /animation:\s*none/.test(css) && /transition:\s*none/.test(css));
check("the banner lifts above the install prompt when both show", /body:has\(\.pwa-banner\) \.cookie-consent/.test(css));
check("the banner lifts above the chat bubble on narrow screens", /@media \(max-width: 860px\)/.test(css) && /bottom:\s*86px/.test(css));
check("dark mode styles are scoped to the dark theme", /:root\[data-theme="dark"\] \.cookie-consent\s*\{/.test(dark));
const footer = read("src/brand-2026.css");
check("the banner sits above the install prompt", /z-index:\s*1250/.test(css));
check("the footer stays above the banner", /\.site-footer\s*\{[^}]*z-index:\s*1260/s.test(footer));
check("the header and skip link stay above the footer", /\.site-header\s*\{[^}]*z-index:\s*1270/s.test(footer) && /\.skip-link\s*\{[^}]*z-index:\s*1280/s.test(footer));

console.log(`\n${failures === 0 ? "cookie consent OK" : `${failures} cookie consent check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
