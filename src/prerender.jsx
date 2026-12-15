import { renderToString } from "react-dom/server";
import { StaticRouter } from "react-router";
import App from "./App";

/* Server-side rendering entry, built by `vite build --ssr` and consumed by
   scripts/prerender.mjs.

   The public marketing pages were a JavaScript-only shell, so an automated
   crawler — and any non-JavaScript client — saw an empty <div id="root">.
   Rendering them at build time makes the real text part of the HTML, which the
   website knowledge synchroniser reads. Interactive behaviour still starts
   from the same client bundle as before. */

export const PUBLIC_ROUTES = [
  { path: "/", file: "index.html" },
  { path: "/services", file: "services.html" },
  { path: "/products", file: "products.html" },
  { path: "/pricing", file: "pricing.html" },
  { path: "/about", file: "about.html" },
  { path: "/who-we-help", file: "who-we-help.html" },
  { path: "/projects", file: "projects.html" },
  { path: "/reviews", file: "reviews.html" },
  { path: "/contact", file: "contact.html" },
  { path: "/start-a-project", file: "start-a-project.html" },
  { path: "/privacy-policy", file: "privacy-policy.html" },
  { path: "/terms-of-service", file: "terms-of-service.html" },
  { path: "/cookie-policy", file: "cookie-policy.html" },
  { path: "/billing-policy", file: "billing-policy.html" },
  { path: "/acceptable-use-policy", file: "acceptable-use-policy.html" },
];

export function render(url) {
  return renderToString(
    <StaticRouter location={url}>
      <App />
    </StaticRouter>
  );
}
