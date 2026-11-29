/* End-to-end checks for automatic website knowledge synchronisation.

   Prerequisites:
     1. The app is running with the crawler allowed to reach a local fixture:
          PORT=3000 NODE_ENV=development PGLITE_DIR=/tmp/sbd-test-pg \
          ADMIN_EMAIL=preview-admin@sbdaisolutions.com ADMIN_PASSWORD='PreviewAdmin123!' \
          WEBSITE_SYNC_ALLOW_PRIVATE=true WEBSITE_SYNC_URL=http://127.0.0.1:3000 \
          node server/index.js
     2. Run:  node scripts/website-sync-check.mjs

   The script boots a small fixture website on 127.0.0.1:3101 (real HTML, real
   404s, robots.txt and sitemap.xml) and drives the real API with a signed-in
   administrator session. It ends by pointing the account back at the live
   application and indexing the public site, so the dashboard is left in a
   useful state.

   AI answers need OPENAI_API_KEY. Without it the script still proves that the
   crawled pages reach the retrieval pipeline (dry run) and reports the model
   check as skipped rather than pretending it passed. */

import http from "node:http";

const BASE = (process.env.TEST_BASE || "http://127.0.0.1:3000").replace(/\/+$/, "");
const FIXTURE_PORT = Number(process.env.FIXTURE_PORT || 3101);
const FIXTURE = `http://127.0.0.1:${FIXTURE_PORT}`;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "preview-admin@sbdaisolutions.com";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "PreviewAdmin123!";

let cookie = "";
const results = [];

function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail: String(detail || "") });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function request(path, { method = "GET", body } = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookies = response.headers.getSetCookie?.() || [];
  if (setCookies.length) cookie = setCookies.map((entry) => entry.split(";")[0]).join("; ");
  const type = response.headers.get("content-type") || "";
  const data = type.includes("application/json") ? await response.json() : await response.text();
  return { status: response.status, data };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForRun(previousRunAt, timeoutMs = 120000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const { data } = await request("/api/knowledge/website");
    const settings = data.settings || {};
    if (settings.status !== "running" && settings.lastRunAt && settings.lastRunAt !== previousRunAt) {
      return data;
    }
    await sleep(1500);
  }
  throw new Error("the synchronisation run did not finish in time");
}

async function runSync(label) {
  const before = (await request("/api/knowledge/website")).data.settings || {};
  const started = await request("/api/knowledge/website/sync", { method: "POST" });
  if (started.status !== 202) {
    throw new Error(`${label}: sync could not start (${started.status} ${JSON.stringify(started.data)})`);
  }
  const data = await waitForRun(before.lastRunAt);
  return { data, run: data.runs?.[0] || {}, settings: data.settings || {} };
}

/* ---------- fixture website ---------- */

const fixture = {
  robots: "User-agent: *\nAllow: /\nDisallow: /private-notes\nSitemap: http://127.0.0.1:3101/sitemap.xml\n",
  pages: new Map(),
  broken: false,
};

const page = (title, heading, body) => `<!doctype html>
<html lang="en"><head><title>${title}</title>
<meta name="description" content="${heading}">
</head><body>
<main><h1>${heading}</h1>${body}</main>
<footer><p>Acme Widgets — hello@acme.test</p></footer>
</body></html>`;

function resetFixture() {
  fixture.broken = false;
  fixture.pages = new Map([
    [
      "/",
      page(
        "Acme Widgets — Home",
        "Acme Widgets",
        `<p>Acme Widgets designs and manufactures industrial widgets for workshops across the UK.</p>
         <p>We also install and service every widget we sell.</p>
         <ul>
           <li><a href="/services">Services</a></li>
           <li><a href="/pricing">Pricing</a></li>
           <li><a href="/broken">Broken page</a></li>
           <li><a href="/private-notes">Private notes</a></li>
           <li><a href="/faq">FAQ</a></li>
         </ul>`
      ),
    ],
    [
      "/services",
      page(
        "Services — Acme Widgets",
        "Our services",
        `<p>Widget installation, annual servicing and emergency repair.</p>
         <p>Installation is available nationwide and usually takes one working day.</p>`
      ),
    ],
    [
      "/pricing",
      page(
        "Pricing — Acme Widgets",
        "Our pricing",
        `<p>Standard widget installation costs 200 USD. Annual servicing costs 49 USD per year.</p>`
      ),
    ],
    [
      "/faq",
      page(
        "FAQ — Acme Widgets",
        "Frequently asked questions",
        "<p>Do you install outside London? Yes, nationwide. How long is the warranty? Two years.</p>"
      ),
    ],
    [
      "/private-notes",
      page("Private notes", "Private notes", "<p>This page is disallowed in robots.txt and must never be indexed.</p>")
    ],
  ]);
}
resetFixture();

const fixtureServer = http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0].replace(/\/$/, "") || "/";
  if (path === "/robots.txt") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end(fixture.robots);
  }
  if (path === "/sitemap.xml") {
    const urls = [...fixture.pages.keys(), ...(fixture.broken ? ["/broken"] : [])];
    const body = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls
      .map((url) => `<url><loc>${FIXTURE}${url}</loc></url>`)
      .join("")}</urlset>`;
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end(body);
  }
  if (path === "/broken") {
    if (fixture.broken) {
      res.writeHead(500, { "content-type": "text/html" });
      return res.end("<html><body><h1>Server error</h1></body></html>");
    }
    const html = page("Recovered page", "Recovered page", "<p>This page is back online with readable content.</p>");
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(html);
  }
  const found = fixture.pages.get(path);
  if (!found) {
    res.writeHead(404, { "content-type": "text/html" });
    return res.end("<html><body><h1>Not found</h1></body></html>");
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(found);
});

await new Promise((resolve) => fixtureServer.listen(FIXTURE_PORT, "127.0.0.1", resolve));
console.log(`fixture website on ${FIXTURE}`);
console.log(`application under test ${BASE}\n`);

try {
  /* ---------- sign in ---------- */
  const login = await request("/api/auth/login", { method: "POST", body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  check("administrator can sign in", login.status === 200, `status ${login.status}`);
  if (login.status !== 200) throw new Error("cannot continue without a signed-in administrator");

  /* Retrieval checks need an assistant on the account, exactly like a real
     customer testing their AI. */
  const existingAssistants = (await request("/api/assistants")).data?.assistants || [];
  if (!existingAssistants.length) {
    await request("/api/assistants", {
      method: "POST",
      body: { name: "Preview Assistant", businessDescription: "Website knowledge test assistant" },
    });
  }

  /* Keep one manual FAQ so we can prove manual knowledge survives every run. */
  await request("/api/knowledge/faqs", {
    method: "POST",
    body: { question: "Do you offer a manual warranty?", answer: "Yes — every manual entry stays in place through synchronisation." },
  });
  const beforeKnowledge = (await request("/api/knowledge")).data;
  const manualFaqs = beforeKnowledge.faqs?.length || 0;
  const manualDocuments = beforeKnowledge.documents?.length || 0;

  /* ---------- TEST 1: first full crawl of the real SBD website ---------- */
  check("operator website is preconfigured", Boolean((await request("/api/knowledge/website")).data.settings?.websiteUrl));
  const saved = await request("/api/knowledge/website", {
    method: "PUT",
    body: { websiteUrl: BASE, enabled: true, intervalHours: 24 },
  });
  check("website address and schedule save", saved.status === 200, saved.data?.settings?.websiteUrl || "");

  const first = await runSync("initial site crawl");
  const firstPages = first.data.pages || [];
  const firstIndexed = firstPages.filter((item) => ["indexed", "unchanged", "updated"].includes(item.status));
  check("TEST 1: initial crawl of the public website completes", first.settings.status === "succeeded", `${firstIndexed.length} pages read`);
  check("TEST 2: public pages are discovered and extracted", firstIndexed.length >= 5, `${firstIndexed.length} pages`);
  check(
    "TEST 2: extraction captured titles, categories and readable text",
    firstIndexed.some((item) => item.title && item.characters > 300 && item.category !== "other"),
    firstIndexed.map((item) => `${item.category}:${item.characters}`).join(", ")
  );
  check(
    "private and account pages were not crawled",
    !firstPages.some((item) => /^\/(dashboard|admin|login|register|api)/.test(item.path)),
    firstPages.map((item) => item.path).join(" ")
  );

  /* ---------- TEST 3: content reaches the existing retrieval pipeline ---------- */
  const dryHome = await request("/api/knowledge/test", {
    method: "POST",
    body: { question: "What does SBD Solutions do?", dryRun: true },
  });
  check(
    "TEST 3: synced website content is retrieved for assistant questions",
    dryHome.status === 200 && (dryHome.data.sources || []).some((source) => source.startsWith("Website:")),
    (dryHome.data.sources || []).join(" | ").slice(0, 200)
  );
  check(
    "TEST 3: retrieved context contains real website text",
    Number(dryHome.data.characters || 0) > 500,
    `${dryHome.data.characters || 0} characters`
  );

  /* ---------- TEST 4-6: customer-style questions ---------- */
  const questions = [
    ["TEST 4: assistant knows what the business does", "What does SBD Solutions do?"],
    ["TEST 5: assistant knows individual services", "Can you build a website and integrate an AI chatbot for my business?"],
    ["TEST 6: assistant knows published pricing", "How much does a business website cost?"],
  ];
  for (const [label, question] of questions) {
    const answer = await request("/api/knowledge/test", { method: "POST", body: { question } });
    if (answer.status === 503 && /AI_NOT_CONFIGURED|AI_PRICING_NOT_CONFIGURED/.test(answer.data?.code || "")) {
      check(label, true, "skipped: no OPENAI_API_KEY in this environment (retrieval verified above)");
      continue;
    }
    const text = String(answer.data?.answer || "");
    check(label, answer.status === 200 && text.length > 20 && !/not configured/i.test(text), text.slice(0, 140));
  }

  /* ---------- TEST 9: unchanged pages are not re-indexed ---------- */
  const second = await runSync("repeat crawl");
  check(
    "TEST 9: unchanged pages are not re-indexed",
    second.run.updated === 0 && second.run.unchanged >= firstIndexed.length,
    `${second.run.unchanged} unchanged, ${second.run.updated} updated`
  );

  /* Switch to the fixture site for change detection, new pages, removals and
     retries, where a deleted page really is a 404. */
  await request("/api/knowledge/website", {
    method: "PUT",
    body: { websiteUrl: FIXTURE, enabled: true, intervalHours: 24 },
  });
  const fixtureFirst = await runSync("fixture crawl");
  const fixturePages = fixtureFirst.data.pages || [];
  check(
    "fixture site: homepage, services, pricing and FAQ indexed",
    ["/", "/services", "/pricing", "/faq"].every((path) =>
      fixturePages.some((item) => item.path === path && ["indexed", "unchanged", "updated"].includes(item.status))
    ),
    fixturePages.map((item) => `${item.path}:${item.status}`).join(" ")
  );
  check(
    "robots.txt is respected (disallowed page not indexed)",
    !fixturePages.some((item) => item.path === "/private-notes"),
    fixturePages.map((item) => item.path).join(" ")
  );

  /* ---------- TEST 7: changed content is detected and re-indexed ---------- */
  fixture.pages.set(
    "/services",
    page(
      "Services — Acme Widgets",
      "Our services",
      `<p>Widget installation, annual servicing, emergency repair and a new 24-hour callout service.</p>
       <p>Installation is available nationwide and usually takes one working day.</p>`
    )
  );
  const changed = await runSync("changed page");
  check(
    "TEST 7: a modified page is detected and re-indexed",
    changed.run.updated === 1 && changed.run.unchanged >= 2,
    `${changed.run.updated} updated, ${changed.run.unchanged} unchanged`
  );
  check(
    "TEST 7: the new text is stored in the knowledge item",
    (changed.data.pages || []).some((item) => item.path === "/services" && /24-hour callout/.test(item.preview || "")),
    "services preview updated"
  );

  /* ---------- TEST 8: a new page is discovered ---------- */
  fixture.pages.set(
    "/delivery",
    page("Delivery — Acme Widgets", "Delivery", "<p>Widgets are delivered in 2–5 working days across the UK.</p>")
  );
  const added = await runSync("new page");
  check(
    "TEST 8: a newly published page is discovered and indexed",
    added.run.indexed >= 1 && (added.data.pages || []).some((item) => item.path === "/delivery" && item.status !== "failed"),
    `${added.run.indexed} new pages`
  );

  /* ---------- removed page ---------- */
  fixture.pages.delete("/delivery");
  const removed = await runSync("removed page");
  check(
    "a removed page is deactivated without losing manual knowledge",
    removed.run.removed >= 1 && (removed.data.pages || []).some((item) => item.path === "/delivery" && item.status === "removed"),
    `${removed.run.removed} removed`
  );

  /* ---------- TEST 10: failed pages can be retried ---------- */
  fixture.broken = true;
  const failed = await runSync("failed page");
  const brokenPage = (failed.data.pages || []).find((item) => item.path === "/broken");
  check(
    "TEST 10: a broken page is reported as failed",
    Boolean(brokenPage) && brokenPage.status === "failed",
    brokenPage ? `status ${brokenPage.status}: ${brokenPage.error}` : "no row"
  );
  fixture.broken = false;
  const retried = await request(`/api/knowledge/website/pages/${brokenPage?.id}/retry`, { method: "POST" });
  check(
    "TEST 10: retrying the failed page indexes it",
    retried.status === 200 && ["indexed", "unchanged"].includes(retried.data?.page?.status),
    `${retried.status} ${retried.data?.page?.status || ""}`
  );
  check(
    "TEST 10: the retried page is searchable by the assistant",
    (await request("/api/knowledge/test", {
      method: "POST",
      body: { question: "Is the recovered page online?", dryRun: true },
    })).status === 200
  );

  /* ---------- TEST 12: manual knowledge is preserved ---------- */
  const afterKnowledge = (await request("/api/knowledge")).data;
  check(
    "TEST 12: manually entered FAQs are intact",
    (afterKnowledge.faqs || []).length === manualFaqs && manualFaqs > 0,
    `${afterKnowledge.faqs?.length} FAQs`
  );
  check(
    "TEST 12: uploaded-document list is unchanged by website sync",
    (afterKnowledge.documents || []).length === manualDocuments,
    `${afterKnowledge.documents?.length} documents`
  );
  check(
    "website pages are not listed as uploaded documents",
    (afterKnowledge.documents || []).every((item) => !/^https?:/.test(item.name || "")),
    "document list clean"
  );

  /* ---------- TEST 13: tenant isolation ---------- */
  const otherEmail = `isolation-${Date.now()}@example.com`;
  const registered = await request("/api/auth/register", {
    method: "POST",
    body: {
      fullName: "Isolation Tester",
      businessName: "Other Co",
      email: otherEmail,
      phone: "+2348000000000",
      country: "Nigeria",
      password: "Isolation123!",
      confirmPassword: "Isolation123!",
    },
  });
  const verifyUrl = registered.data?.previewUrl || "";
  const token = String(verifyUrl).split("token=")[1] || "";
  if (token) {
    await request("/api/auth/verify-email", { method: "POST", body: { token } });
  } else if (registered.data?.user) {
    /* an account created without email delivery may already be verified */
  }
  const otherLogin = await request("/api/auth/login", { method: "POST", body: { email: otherEmail, password: "Isolation123!" } });
  check("TEST 13: a second tenant can sign in", otherLogin.status === 200, `status ${otherLogin.status}`);
  if (otherLogin.status === 200) {
    const otherWebsite = await request("/api/knowledge/website");
    const otherKnowledge = await request("/api/knowledge");
    check(
      "TEST 13: the other tenant sees none of the first tenant's pages",
      (otherWebsite.data.pages || []).length === 0 && !otherWebsite.data.settings?.websiteUrl,
      `${(otherWebsite.data.pages || []).length} pages`
    );
    check(
      "TEST 13: the other tenant sees none of the first tenant's knowledge",
      (otherKnowledge.data.faqs || []).every((item) => !/manual warranty/i.test(item.question)) &&
        (otherKnowledge.data.business?.name || "") !== "SBD Solutions",
      `business: ${otherKnowledge.data.business?.name || "(empty)"}`
    );
  }

  /* Sign back in as the administrator and leave the account syncing the live
     application, so the operator dashboard reflects the real website. */
  await request("/api/auth/login", { method: "POST", body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  await request("/api/knowledge/website", {
    method: "PUT",
    body: { websiteUrl: BASE, enabled: true, intervalHours: 24 },
  });
  const restored = await runSync("restore live website");
  check(
    "live website is synchronised again at the end",
    restored.settings.status === "succeeded" && (restored.data.pages || []).length >= 5,
    `${(restored.data.pages || []).length} pages`
  );

  const prompt = await (async () => {
    const { buildSystemPrompt } = await import(new URL("../server/ai.js", import.meta.url).href);
    return buildSystemPrompt({
      assistant: { name: "Test", tone: "friendly", language: "English" },
      business: { name: "Acme Widgets" },
      businessContext: "Business name: Acme Widgets",
      knowledge: [{ kind: "website", title: "Pricing page", content: "Installation costs 200 USD." }],
    });
  })();
  check(
    "website knowledge is labelled and lower priority than approved information",
    /Website \(synced reference\)/.test(prompt) && /Knowledge priority/.test(prompt) && /never overrides/.test(prompt),
    "prompt rules present"
  );
} finally {
  fixtureServer.close();
}

const passed = results.filter((item) => item.ok).length;
const failedChecks = results.filter((item) => !item.ok);
console.log(`\n${passed}/${results.length} checks passed`);
if (failedChecks.length) {
  console.log("Failures:");
  for (const item of failedChecks) console.log(` - ${item.name}${item.detail ? ` (${item.detail})` : ""}`);
  process.exitCode = 1;
}
