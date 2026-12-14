/* Legal page checks.
 *
 * Proves what the rewrite promised, without a browser:
 *   1. every legal page is published and renders its own title;
 *   2. each page carries a "Last updated" date and the contact email;
 *   3. each page carries the credit rule word for word;
 *   4. each page has real length and enough numbered sections;
 *   5. no placeholder text survived;
 *   6. the old subscription policy address redirects to the merged page;
 *   7. no legal page states a price that disagrees with the prices in the code;
 *   8. the footer, the sitemap and the in-app links use the current routes.
 *
 * Run after `npm run build`: node scripts/legal-pages-check.mjs
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

const pagePath = (file) => {
  const built = path.join(DIST, file);
  return fs.existsSync(built) ? built : path.join(ROOT, file);
};
const readPage = (file) => {
  const filePath = pagePath(file);
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
};

const CREDIT_RULE = "Unused plan credits end with the plan. Purchased credits stay.";
const EMAIL = "sbdiam.solutions@gmail.com";

const PAGES = [
  { route: "/terms-of-service", file: "terms-of-service.html", title: "Terms of Service", minSections: 16 },
  { route: "/privacy-policy", file: "privacy-policy.html", title: "Privacy Policy", minSections: 16 },
  { route: "/cookie-policy", file: "cookie-policy.html", title: "Cookie Policy", minSections: 9 },
  {
    route: "/billing-policy",
    file: "billing-policy.html",
    title: "Subscription, Billing, Refund and Cancellation Policy",
    minSections: 14,
  },
  { route: "/acceptable-use-policy", file: "acceptable-use-policy.html", title: "Acceptable Use Policy", minSections: 11 },
];

/* Plain text of the rendered page, for word counts and text checks. */
const plainText = (html) =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();

/* Prices that the site actually charges, read from the plan arrays. */
const priceSources = ["src/pages/Pricing.jsx", "src/pages/Products.jsx"];
const codePrices = new Set();
for (const file of priceSources) {
  const source = fs.readFileSync(path.join(ROOT, file), "utf8");
  for (const match of source.matchAll(/price:\s*"\$(\d[\d,]*)"|usd:\s*(\d+(?:\.\d+)?)/g)) {
    const value = match[1] || match[2];
    if (value) codePrices.add(Number(String(value).replace(/,/g, "")));
  }
}
check("plan prices were read from the code", codePrices.size >= 7, [...codePrices].sort((a, b) => a - b).join(", "));

for (const page of PAGES) {
  console.log(`\n— ${page.route} —`);
  const html = readPage(page.file);
  check(`${page.file} is published`, html.length > 0);

  if (!html) continue;

  const text = plainText(html);
  const words = text ? text.split(" ").length : 0;

  check("renders its title", html.includes(`<h1>${page.title}</h1>`) || text.includes(page.title), page.title);
  check("states a Last updated date in December 2026", /Last updated:\s*\d{1,2} December 2026/.test(text), (text.match(/Last updated:[^|]{0,30}/) || [""])[0].trim());
  check("contains the contact email", html.includes(EMAIL));
  check("contains the credit rule word for word", text.includes(CREDIT_RULE));
  check("contains no placeholder text", !/\b(TODO|TBD|Lorem ipsum|XXX|placeholder text)\b/i.test(text));
  check("has real length", words >= 1800 && words <= 4000, `${words} words`);

  const sections = (html.match(/<h2><span aria-hidden="true">/g) || []).length;
  check(`has at least ${page.minSections} numbered sections`, sections >= page.minSections, `${sections} sections`);

  const numbered = (html.match(/data-number="\d+\.\d+"/g) || []).length;
  check("numbers its clauses", numbered >= 8, `${numbered} clauses`);

  const stated = [...text.matchAll(/\$(\d[\d,]*)/g)].map((match) => Number(match[1].replace(/,/g, "")));
  const wrong = [...new Set(stated.filter((value) => !codePrices.has(value)))];
  check("states no price that disagrees with the code", wrong.length === 0, wrong.length ? `unknown: ${wrong.join(", ")}` : `${stated.length} price mentions`);

  /* The exact wording must appear wherever credits are discussed; this checks
     the sentence was not paraphrased into a similar sentence. */
  check("keeps the exact credit sentence intact", html.includes("Unused plan credits end with the plan. Purchased credits stay."));
}

console.log("\n— removed routes and links —");
const redirect = readPage("subscription-policy.html");
check("the old subscription route is published", redirect.length > 0);
check(
  "the old subscription route redirects instead of 404",
  /http-equiv="refresh"\s+content="0;\s*url=\/billing-policy"/.test(redirect) &&
    /location\.replace\("\/billing-policy"/.test(redirect),
  "meta refresh plus script redirect"
);
check("the redirect page is not indexed", /name="robots"\s+content="noindex/.test(redirect));
check("the redirect page points its canonical at the merged page", /rel="canonical"\s+href="[^"]*\/billing-policy"/.test(redirect));

const server = fs.readFileSync(path.join(ROOT, "server/index.js"), "utf8");
check(
  "the server answers the old route with a permanent redirect",
  server.includes('app.get(["/subscription-policy", "/subscription-policy.html"]') &&
    server.includes('res.redirect(301, "/billing-policy")')
);

const footer = fs.readFileSync(path.join(ROOT, "src/components/Footer.jsx"), "utf8");
check("the footer links the merged billing page", footer.includes('to="/billing-policy"'));
check("the footer no longer links the removed route", !footer.includes('to="/subscription-policy"'));

const app = fs.readFileSync(path.join(ROOT, "src/App.jsx"), "utf8");
check("the app routes the merged page", app.includes('path="billing-policy"'));
check("the app redirects the old route", app.includes('<Navigate to="/billing-policy" replace />'));
check("no page imports the deleted subscription page", !fs.existsSync(path.join(ROOT, "src/pages/legal/SubscriptionPolicy.jsx")));

const inApp = ["src/pages/dashboard/Subscriptions.jsx", "src/pages/auth/Register.jsx", "src/pages/auth/Login.jsx"]
  .map((file) => fs.readFileSync(path.join(ROOT, file), "utf8"))
  .join("\n");
check("in-app links do not use the removed route", !inApp.includes('"/subscription-policy"'));

const sitemap = fs.readFileSync(path.join(ROOT, "sitemap.xml"), "utf8");
check("the sitemap has the merged billing page", sitemap.includes("/billing-policy"));
check("the sitemap does not list the removed route", !sitemap.includes("/subscription-policy"));

const rootPages = fs.readdirSync(ROOT).filter((file) => file.endsWith(".html"));
const offenders = rootPages.filter((file) => {
  if (file === "subscription-policy.html") return false; // the redirect page itself
  return fs.readFileSync(path.join(ROOT, file), "utf8").includes('href="/subscription-policy"');
});
check("no published page links the removed route", offenders.length === 0, offenders.join(", "));

console.log(`\n${failures === 0 ? "legal pages OK" : `${failures} legal page check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
