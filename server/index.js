import fs from "node:fs";
import path from "node:path";
import express from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { ZodError } from "zod";
import { env, dbConfigured, emailConfigured, aiConfigured } from "./env.js";
import { aiStatus } from "./ai.js";
import { emailProviderName, emailProviders, mailStatusSnapshot } from "./mail.js";
import { senderWarning, emailHealthSnapshot } from "./mail-check.js";
import { dbKind, dbState, getImplementation } from "./db.js";
import authRoutes from "./routes/auth.js";
import businessRoutes from "./routes/business.js";
import knowledgeRoutes from "./routes/knowledge.js";
import assistantRoutes from "./routes/assistants.js";
import conversationRoutes from "./routes/conversations.js";
import overviewRoutes from "./routes/overview.js";
import supportRoutes from "./routes/support.js";
import customRequestRoutes from "./routes/custom-requests.js";
import adminRoutes from "./routes/admin.js";
import widgetRoutes from "./routes/widget.js";
import subscriptionRoutes from "./routes/subscriptions.js";
import leadRoutes from "./routes/leads.js";
import projectRoutes from "./routes/projects.js";
import paymentWebhooks from "./routes/payment-webhooks.js";
import liveRoutes from "./routes/live.js";
import usageRoutes from "./routes/usage.js";
import notificationRoutes from "./routes/notifications.js";
import staffRoutes from "./routes/staff.js";
import reviewRoutes from "./routes/reviews.js";
import { pushConfigured, pushPublicConfig } from "./push.js";
import { startSupportQueueSweeper } from "./support-settings.js";
import { startAutoRenewSweeper } from "./renewals.js";
import { runPlanExpirySweeps, startPlanExpirySweeper } from "./plan-expiry.js";
import { loadMailStatus } from "./mail.js";
import { startRetentionSweeper } from "./retention.js";
import crypto from "node:crypto";
import {
  configureWebsiteSyncTarget,
  schedulerSnapshot,
  schedulerState,
  startWebsiteSyncScheduler,
  syncDueAccounts,
} from "./website-sync.js";

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));

/* Provider webhooks are signed over the exact raw body, so they must be mounted
   before the JSON parser consumes it. */
app.use("/api/webhooks", paymentWebhooks);

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

/* Authenticated JSON must never be served from a browser or proxy cache; a
   cached empty list made uploaded training look like it had vanished. */
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store, max-age=0");
  res.set("Pragma", "no-cache");
  next();
});

/* A broad ceiling for the whole API, on top of the strict auth limiter. It
   protects expensive endpoints (AI, uploads, receipts) from a single client
   without throttling normal dashboard use. */
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1200,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: (req) => req.path === "/health",
  message: { error: "Too many requests. Please wait a moment and try again." },
});

/* Cookie-authenticated writes must come from this site. A request with a
   foreign Origin is refused before any route can act on it; requests without
   an Origin header (native clients, curl, same-origin form posts) still work. */
function sameOriginWrite(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const origin = req.get("origin");
  if (!origin) return next();
  let host = "";
  try {
    host = new URL(origin).host;
  } catch {
    return res.status(403).json({ error: "This request did not come from the SBD Solutions site." });
  }
  /* Behind a proxy (including the Cloud preview), the browser's Origin is the
     public hostname while req.host is the upstream address, so the forwarded
     host must count as this site too. */
  const allowed = new Set(
    [
      req.get("host"),
      req.get("x-forwarded-host"),
      new URL(env.appUrl || "http://localhost").host,
    ].filter(Boolean)
  );
  if (!allowed.has(host)) {
    /* Browsers mark their own requests with Sec-Fetch-Site, a header scripts
       cannot forge. It keeps this check correct behind reverse proxies whose
       internal Host differs from the public hostname. */
    if (req.get("sec-fetch-site") !== "same-origin") {
      return res.status(403).json({ error: "This request did not come from the SBD Solutions site." });
    }
  }
  return next();
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 40,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many attempts. Please wait a few minutes and try again." },
});

app.use("/api", apiLimiter);
app.use("/api", sameOriginWrite);

app.get("/api/db-test", async (req, res) => {
  try {
    const db = await getImplementation();
    const result = await db.query("select now() as now, current_database() as db");
    res.json({ ok: true, ...result[0], kind: dbKind() });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message, stack: error.stack });
  }
});

app.get("/api/health", async (req, res) => {
  /* Kicks off a background, read-only sender check; never blocks this probe. */
  const mail = emailHealthSnapshot();
  /* The last scheduler tick and the next due account, read from the database.
     A failing read never breaks the probe: Render restarts a service whose
     health check fails. */
  let schedulerHealth = { lastTickAt: schedulerState.lastTickAt };
  if (dbState.ready) {
    try {
      schedulerHealth = await schedulerSnapshot();
    } catch (error) {
      schedulerHealth = {
        started: schedulerState.started,
        startedAt: schedulerState.startedAt,
        lastTickAt: schedulerState.lastTickAt,
        lastTickClaimed: schedulerState.lastTickClaimed,
        lastTickError: schedulerState.lastTickError,
        lastKeepAwakeAt: schedulerState.lastKeepAwakeAt,
        lastKeepAwakeOk: schedulerState.lastKeepAwakeOk,
        snapshotError: String(error.message || error).slice(0, 300),
      };
    }
  }
  res.json({
    ...(mail ? { emailHealth: mail } : {}),
    ok: true,
    database: dbKind() || "not-initialised",
    dbReady: dbState.ready,
    dbError: dbState.error || null,
    dbErrorStack: dbState.error && dbState.error.stack ? dbState.error.stack.split('\n').slice(0, 3).join('\n') : null,
    emailConfigured,
    emailProvider: emailProviderName,
    emailProviders: emailProviders(),
    emailProviderRequested: env.mail.provider || "",
    /* Whether operator alerts have an address and an account. Booleans and a
       count only — never the address itself. */
    adminAlerts: {
      recipientsConfigured: env.adminEmails.length > 0,
      recipientCount: env.adminEmails.length,
      adminPasswordConfigured: Boolean(env.adminPassword),
    },
    /* Why the last outgoing message failed, if any: reason code and a short
       provider message with every email address stripped out. */
    mailStatus: mailStatusSnapshot(),
    /* Which sender variables this service can actually see. Presence only — no values. */
    emailEnv: {
      BREVO_API_KEY: Boolean(process.env.BREVO_API_KEY),
      BRAVO_API_KEY: Boolean(process.env.BRAVO_API_KEY),
      RESEND_API_KEY: Boolean(process.env.RESEND_API_KEY),
      SMTP_HOST: Boolean(process.env.SMTP_HOST),
      MAIL_FROM: process.env.MAIL_FROM ? "set" : "default",
      MAIL_REPLY_TO: process.env.MAIL_REPLY_TO ? "set" : "empty",
      PROJECT_ENQUIRY_EMAIL: process.env.PROJECT_ENQUIRY_EMAIL ? "set" : "default",
      EMAIL_PROVIDER: process.env.EMAIL_PROVIDER || "auto",
    },
    aiConfigured,
    /* Model name and the last upstream AI failure (no keys, no customer data). */
    ai: {
      model: env.openai.model,
      lastFailure: aiStatus.lastFailure,
    },
    /* Whether automatic phone push is available. Booleans only. */
    push: { configured: pushConfigured(), publicConfig: true, diagnostics: true },
    /* Human support queue: the in-process sweeper that turns overdue waits into
       missed requests, and whether settings/timing endpoints are mounted. */
    humanSupport: {
      queueSweeper: supportSweeperStarted,
      countdown: "server-deadline",
    },
    /* Plan expiry: whether the minute sweep is running and which expiry rules
       the running server carries. Lets a deploy be confirmed from outside. */
    plans: {
      expirySweep: planExpiryStarted,
      /* Bumped when the expiry rules change, so a deploy can be confirmed
         from outside without reading the database. */
      engine: "due-time-v8",
      customAgreementExpiry: true,
      legacyPlanRepair: true,
      concurrentPlans: true,
      /* Expiry now stops every paid service, not only credits, and sends the
         pre-expiry and expiry notices. */
      fullServiceLockout: true,
      planNotices: true,
      /* Admin deactivation uses the same full stop, with no credit clawback. */
      manualDeactivation: true,
    },
    /* Website knowledge scheduler state and whether an explicit owning account
       is configured. Counts and times only — no address, no tenant data. */
    websiteSync: {
      scheduler: env.websiteSync.scheduler,
      targetAccountConfigured: Boolean(env.websiteSync.accountEmail),
      ...schedulerHealth,
    },
    /* Webhook signing is configured per provider (booleans only). */
    paymentWebhooks: {
      paystack: Boolean(env.payments.paystack.webhookSecret),
      flutterwave: Boolean(env.payments.flutterwave.webhookSecret),
    },
    /* Which ways customers can pay. Booleans only — no keys or account numbers. */
    paymentMethods: {
      online: Boolean(
        process.env.FLUTTERWAVE_SECRET_KEY ||
          process.env.FLW_SECRET_KEY ||
          process.env.PAYSTACK_SECRET_KEY
      ),
      provider:
        process.env.FLUTTERWAVE_SECRET_KEY || process.env.FLW_SECRET_KEY
          ? "flutterwave"
          : process.env.PAYSTACK_SECRET_KEY
            ? "paystack"
            : "",
      bank: Boolean(process.env.PAYMENT_ACCOUNT_NUMBER && process.env.PAYMENT_ACCOUNT_NAME),
    },
    /* Origin that verification and reset links use — safe to show, it is public. */
    publicUrl: env.appUrl,
    environment: env.nodeEnv,
  });
});

/* Public Firebase web config for the service worker. It contains only the
   values Google ships to every browser (API key, project id, sender id, app
   id, VAPID key); the service-account private key never leaves the server.
   The worker needs this without a session after every browser restart, which
   is why it is mounted before the database-readiness guard. */
app.get("/api/push/public", (req, res) => {
  const config = pushPublicConfig();
  res.json({ enabled: config.enabled, config: config.config, vapidKey: config.vapidKey });
});

/* Keep answering while the database is still starting, with a clear message
   rather than a crash or an empty 500. */
app.use("/api", (req, res, next) => {
  if (dbState.ready) return next();
  res.status(503).json({
    error: "The platform database is still starting up. Please try again in a few seconds.",
    code: "DB_NOT_READY",
  });
});

app.use("/api/auth", authLimiter, authRoutes);
app.use("/api/business", businessRoutes);
app.use("/api/knowledge", knowledgeRoutes);
app.use("/api/assistants", assistantRoutes);
app.use("/api/conversations", conversationRoutes);
app.use("/api/overview", overviewRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/widget", widgetRoutes);
app.use("/api/subscriptions", subscriptionRoutes);
app.use("/api/leads", leadRoutes);
app.use("/api/projects", projectRoutes);
app.use("/api/live", liveRoutes);
app.use("/api/usage", usageRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/staff", staffRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/custom-requests", customRequestRoutes);

/* A Render Cron Job (or any scheduler) can drive website synchronisation with
   a shared secret, instead of relying on the in-process scheduler. Both paths
   read the same durable `next_sync_at`, so a run is never done twice. */
app.post("/api/cron/website-sync", async (req, res) => {
  const secret = env.websiteSync.cronSecret;
  if (!secret) return res.status(404).json({ error: "Endpoint not found." });
  const provided =
    req.get("x-cron-secret") || String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(String(provided || ""));
  const b = Buffer.from(secret);
  const match = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!match) return res.status(401).json({ error: "Unauthorized" });
  try {
    const results = await syncDueAccounts({ limit: 5 });
    res.json({ ok: true, runs: results.length, results: results.map((entry) => entry.summary) });
  } catch (error) {
    console.error("[website-sync] cron run failed:", error.message);
    res.status(500).json({ error: "A synchronisation run failed. Check the dashboard for details." });
  }
});

app.use("/api", (req, res) => {
  res.status(404).json({ error: "Endpoint not found." });
});

/* The embeddable chat widget any customer can paste into their own website. */
const WIDGET_SCRIPT = path.resolve("server/widget-embed.js");
app.get("/widget.js", (req, res) => {
  res.type("application/javascript");
  /* The widget is code, not content: a cached copy keeps showing behaviour that
     has already been fixed (including the old duplicate joined note). Never let
     a browser or CDN reuse it without asking the server. */
  res.set("Cache-Control", "no-store, max-age=0, must-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  res.set("Access-Control-Allow-Origin", "*");
  res.sendFile(WIDGET_SCRIPT);
});

/* Static site: the built app in dist/, with clean URLs mapped to the real
   prerendered .html files. */
const DIST = path.resolve("dist");
/* Public routes are prerendered; everything else boots the plain shell so the
   client-side router decides what to show. */
const APP_SHELL = fs.existsSync(path.join(DIST, "app-shell.html")) ? "app-shell.html" : "index.html";

const hasBuild = fs.existsSync(path.join(DIST, "index.html"));
const WEB_ROOT = hasBuild ? DIST : path.resolve(".");

if (!hasBuild) {
  console.warn("[web] dist/ is missing — the build step did not run. Serving the prerendered pages committed at the repo root.");
}

/* The operator area is unlisted: keep it out of search engines. */
app.use("/admin", (req, res, next) => {
  res.set("X-Robots-Tag", "noindex, nofollow");
  next();
});

/* The subscription policy merged into the billing policy. Old links, bookmarks
   and search results keep working: this answers with a permanent redirect
   instead of a 404, before the static files are consulted. */
app.get(["/subscription-policy", "/subscription-policy.html"], (req, res) => {
  res.set("Cache-Control", "no-cache");
  res.redirect(301, "/billing-policy");
});

if (fs.existsSync(WEB_ROOT)) {
  app.use(
    express.static(WEB_ROOT, {
      extensions: ["html"],
      maxAge: env.isProd ? "1h" : 0,
      /* Pages must revalidate so a deploy is visible immediately; hashed
         assets keep their long cache. A stale shell is why a newly added
         script (the chat widget) can look missing. */
      setHeaders(res, filePath) {
        if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
      },
    })
  );
  /* PWA assets live in public/. They are copied into dist/ by the build, but
     serving them as a fallback keeps the manifest, service worker and icons
     available even if a host only published the app shell. Without this the
     SPA fallback below answered /firebase-messaging-sw.js with HTML, so the
     worker could not register and push never reached the browser. */
  app.use(
    express.static(path.resolve("public"), {
      maxAge: env.isProd ? "1h" : 0,
      setHeaders(res, filePath) {
        if (filePath.endsWith("firebase-messaging-sw.js")) {
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Service-Worker-Allowed", "/");
          res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        }
        if (filePath.endsWith("manifest.webmanifest")) {
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
        }
      },
    })
  );

  /* PWA assets live in public/. The build copies them into dist/, but serving
     them as a fallback keeps the manifest, service worker and icons available
     even if a host only published the app shell. Without this the SPA fallback
     below answered /firebase-messaging-sw.js with HTML, so the worker could not
     register and push never reached the browser. */
  app.use(
    express.static(path.resolve("public"), {
      maxAge: env.isProd ? "1h" : 0,
      setHeaders(res, filePath) {
        if (filePath.endsWith("firebase-messaging-sw.js")) {
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Service-Worker-Allowed", "/");
          res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        }
        if (filePath.endsWith("manifest.webmanifest")) {
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
        }
      },
    })
  );

  /* Client-side routing: every non-file path boots the React app. */
  app.use((req, res, next) => {
    if (req.method !== "GET" || req.path.startsWith("/api")) return next();
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(WEB_ROOT, APP_SHELL));
  });
}

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  if (error instanceof ZodError) {
    const fieldErrors = {};
    for (const issue of error.issues) fieldErrors[issue.path.join(".") || "form"] = issue.message;
    return res.status(400).json({ error: error.issues[0]?.message || "Please check the form.", fieldErrors });
  }

  if (error?.code === "AI_NOT_CONFIGURED") {
    return res.status(503).json({ error: error.message, code: "AI_NOT_CONFIGURED" });
  }

  /* No verified model prices: refuse to answer rather than bill an invented
     rate. Operator-facing, and clearly distinct from a model failure. */
  if (error?.code === "AI_PRICING_NOT_CONFIGURED") {
    return res.status(503).json({ error: error.message, code: "AI_PRICING_NOT_CONFIGURED" });
  }

  /* The account has used its monthly SBD AI credits or internal API budget.
     The customer keeps dashboard access and is told to renew or upgrade. */
  if (error?.code === "CREDITS_EXHAUSTED" || error?.code === "SPENDING_LIMIT") {
    return res.status(error.status || 402).json({ error: error.message, code: error.code });
  }

  /* The account's AI service has been cancelled (customer or admin). The
     widget shows "temporarily unavailable" rather than a generic failure. */
  if (error?.code === "SERVICE_CANCELED") {
    return res.status(error.status || 402).json({ error: error.message, code: "SERVICE_CANCELED" });
  }

  /* The model itself failed (quota, rate limit, an unsupported parameter). The
     visitor gets a clear retryable message instead of a generic 500. */
  if (error?.code === "AI_UNAVAILABLE") {
    return res.status(502).json({ error: error.message, code: "AI_UNAVAILABLE" });
  }

  /* Checkout problems the customer can act on: unsupported currency, an amount
     below the provider minimum, or no live exchange rate. */
  if (["FX_UNAVAILABLE", "CURRENCY_UNSUPPORTED", "AMOUNT_TOO_SMALL"].includes(error?.code)) {
    return res.status(error.status || 400).json({ error: error.message, code: error.code });
  }

  if (error?.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({
      error: "That file is larger than the 10 MB limit. Compress the PDF or split it into smaller documents.",
      code: "FILE_TOO_LARGE",
    });
  }

  /* Multer rejects a wrong field name or an unexpected file before the route
     body runs; answer with something the upload form can display. */
  if (String(error?.code || "").startsWith("LIMIT_") || error?.name === "MulterError") {
    return res.status(400).json({
      error: "That upload could not be read. Choose a PDF file and try again.",
      code: "UPLOAD_REJECTED",
    });
  }

  console.error("[api]", error);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

const port = env.port;

/* Bind first: Render needs an open port quickly, and a slow database wake-up
   must not look like a failed deploy. */
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`[server] listening on ${port}`);
  console.log(`[server] database: ${dbConfigured ? "Postgres via DATABASE_URL" : `local PGlite (${env.pgliteDir}) — data is not durable`}`);
  console.log(
    `[server] email: ${
      emailConfigured
        ? `${emailProviders().join(" → ")} configured, ${emailProviderName} first`
        : "not configured — verification links are logged and shown on screen"
    }`
  );
  const mailWarning = emailProviderName === "resend" ? senderWarning() : "";
  if (mailWarning) console.error(`[mail] ${mailWarning}`);
  if (env.mail.provider && emailProviderName !== env.mail.provider) {
    console.error(
      `[mail] EMAIL_PROVIDER=${env.mail.provider} is not usable (missing API key or SMTP host) — sending via ${emailProviderName || "nothing"} instead.`
    );
  }
  console.log(`[server] AI: ${aiConfigured ? `OpenAI ${env.openai.model}` : "not configured — add OPENAI_API_KEY"}`);
  console.log(
    `[server] operator login: ${
      env.adminEmail
        ? `${env.adminEmail}${env.adminPassword ? " (password from ADMIN_PASSWORD)" : " — ADMIN_PASSWORD is missing"}`
        : "no ADMIN_EMAIL set"
    }`
  );
  if (env.isProd && !dbConfigured) {
    console.error("[db] DATABASE_URL is not set in production — data will be lost on every deploy.");
  }
  connectDatabase();
});

server.on("error", (error) => {
  console.error("[server] failed to start:", error.message);
  process.exit(1);
});

let websiteSyncStarted = false;
let supportSweeperStarted = false;
let autoRenewStarted = false;
let planExpiryStarted = false;

async function runMigration() {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const sqlPath = path.resolve(here, "schema.sql");
  const sql = fs.readFileSync(sqlPath, "utf8");
  const statements = sql
    .split(/;\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const db = await getImplementation();
  for (let i = 0; i < statements.length; i++) {
    const statement = statements[i];
    try {
      await db.query(statement);
    } catch (err) {
      console.error(`[db] statement ${i + 1}/${statements.length} failed: ${err.message}`);
      console.error(`[db] statement text: ${statement.slice(0, 200)}`);
      throw err;
    }
  }

  const { env: _env } = await import("./env.js");
  for (const address of _env.adminEmails) {
    await db.query(
      `update users
          set role = 'admin',
              email_verified_at = coalesce(email_verified_at, now()),
              updated_at = now()
        where lower(email) = $1 and (role <> 'admin' or email_verified_at is null)`,
      [address]
    );
  }

  const { ensureEnvAdmin } = await import("./admin-account.js");
  await ensureEnvAdmin();

  console.log(`[db] schema ready (${statements.length} statements)`);
}

async function connectDatabase(attempt = 1) {
  try {
    console.log(`[db] connection attempt ${attempt}: connecting to ${env.databaseUrl ? 'Postgres (DATABASE_URL set)' : 'PGlite (no DATABASE_URL)'}...`);
    const db = await getImplementation();
    const here = path.dirname(new URL(import.meta.url).pathname);
    const sqlPath = path.resolve(here, "schema.sql");
    const sql = fs.readFileSync(sqlPath, "utf8");
    const statements = sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
    for (const statement of statements) {
      await db.query(statement);
    }
    const { env: _env } = await import("./env.js");
    for (const address of _env.adminEmails) {
      await db.query(
        `update users set role = 'admin', email_verified_at = coalesce(email_verified_at, now()), updated_at = now() where lower(email) = $1 and (role <> 'admin' or email_verified_at is null)`,
        [address]
      );
    }
    const { ensureEnvAdmin } = await import("./admin-account.js");
    await ensureEnvAdmin();

    /* One-time correction for accounts auto-assigned a Starter plan or agent
       seats without a verified payment. Paid subscriptions are untouched. */
    const {
      repairPaidInvoiceEntitlements,
      repairUnpaidStarterAccess,
      repairMissingCustomPlanSubscriptions,
      repairLegacyPlanAccess,
    } = await import("./plan-repair.js");
    await repairUnpaidStarterAccess();
    await repairMissingCustomPlanSubscriptions();
    /* Accounts the old code left wrong: an agreement past its agreed end is
       ended with its services, and a standard plan labelled paid without a
       verified payment returns to unpaid. Safe to run on every boot; every
       row it changes is logged first. */
    await repairLegacyPlanAccess();

    /* Every agreement and account whose paid period has already ended is
       closed before it can be read as active again. This also corrects
       existing rows left `active` by the old behaviour, and repeats every
       minute while the server runs, so an agreed end date is applied at that
       moment with no page load. Agreements are closed before the row sweep so
       their seats and grants are withdrawn in the same pass. */
    await runPlanExpirySweeps();
    await loadMailStatus();

    dbState.ready = true;
    dbState.error = null;
    console.log(`[db] connection attempt ${attempt}: ready (${statements.length} statements)`);

    /* Paid invoices that were never applied to the paying account (a custom
       offer the customer paid for but never received, or a new account whose
       plan and credits never activated) are corrected in the background after
       readiness, so a long payment history never delays the health check or the
       first request. The repair runs once and only on invoices the entitlement
       check proves were never provisioned. */
    repairPaidInvoiceEntitlements().catch((error) =>
      console.error(`[repair] paid-invoice backfill failed: ${error.message}`)
    );

    /* Start the website knowledge scheduler only once the schema is ready.
       It reads its due times from the database, so a restart resumes the
       existing schedule instead of forgetting it. */
    if (!websiteSyncStarted) {
      websiteSyncStarted = true;
      try {
        await configureWebsiteSyncTarget();
      } catch (error) {
        console.error(`[website-sync] could not configure the website target: ${error.message}`);
      }
      startWebsiteSyncScheduler();
    }

    /* Marks waiting human requests as missed once their expected time passes,
       and alerts the owner exactly once. Durable state, not browser timers. */
    if (!supportSweeperStarted) {
      supportSweeperStarted = true;
      startSupportQueueSweeper();
    }

    /* Optional automatic monthly renewal. Only accounts that explicitly opted
       in and have a saved provider authorisation are ever charged. */
    if (!autoRenewStarted) {
      autoRenewStarted = true;
      startAutoRenewSweeper();
    }

    /* Marks lapsed periods expired between restarts. */
    if (!planExpiryStarted) {
      planExpiryStarted = true;
      startPlanExpirySweeper();
    }

    /* Resolved conversations keep their message history for 90 days. */
    startRetentionSweeper();
  } catch (error) {
    dbState.ready = false;
    dbState.error = error.message;
    console.error(`[db] connect/migrate attempt ${attempt} failed: ${error.message}`);

    if (attempt < 24) {
      setTimeout(() => connectDatabase(attempt + 1), 5000);
    } else {
      console.error("[db] giving up after 24 attempts (120s) — check DATABASE_URL and that the Neon database accepts connections.");
    }
  }
}
