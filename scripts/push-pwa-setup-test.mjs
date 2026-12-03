/* Automatic push setup + PWA installation checks.

   Covers the parts that can be verified without a phone or Firebase account:
   - production serves the real manifest, service worker, icons and offline page
     (the build used to publish only HTML, so the worker URL returned the app
     shell and push could not register);
   - public push config is complete and never exposes a server credential;
   - a new customer registers, pays, and can register several devices, with
     repeated registration deduped and a token that signs into another account
     moved rather than duplicated;
   - staff invited through the real invitation flow can register their device;
   - a deliberately broken service account fails the test push honestly and
     does not delete the registered device;
   - the browser helper retires the previous token when the browser rotates it.

   Real FCM delivery, Android background display, iOS Home Screen push and the
   Android/desktop install prompts need a real device and real Firebase keys;
   this script does not claim them.

   Run: node scripts/push-pwa-setup-test.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-push-pwa-${Date.now()}`;
process.env.PORT = process.env.PORT || "3157";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "push-pwa-test-secret-0123456789";
process.env.ADMIN_EMAIL = "push-pwa-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Push PWA Operator";
process.env.ADMIN_EMAILS = "push-pwa-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
process.env.PAYMENT_BANK_NAME = "Test Bank";
process.env.PAYMENT_ACCOUNT_NAME = "SBD Solutions";
process.env.PAYMENT_ACCOUNT_NUMBER = "0123456789";
process.env.PAYMENT_INSTRUCTIONS = "Use your invoice reference.";

/* Complete-looking public configuration with an unusable private key. The
   browser does not talk to this key; the server fails at signing time, which
   exercises the honest failure path without any real credential. */
process.env.FIREBASE_PROJECT_ID = "sbd-push-test";
process.env.FIREBASE_CLIENT_EMAIL = "push-test@sbd-push-test.iam.gserviceaccount.com";
process.env.FIREBASE_PRIVATE_KEY = "not-a-real-private-key";
process.env.FIREBASE_API_KEY = "fake-web-api-key";
process.env.FIREBASE_APP_ID = "1:1234567890:web:abcdef123456";
process.env.FIREBASE_MESSAGING_SENDER_ID = "1234567890";
process.env.FIREBASE_VAPID_KEY = "fake-vapid-key";

const { spawn } = await import("node:child_process");
const fs = (await import("node:fs")).default;

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const stamp = Date.now();
const password = "StrongPass123!";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const schema = fs.readFileSync("server/schema.sql", "utf8");
{
  const { query, closeDb } = await import("../server/db.js");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }
  await closeDb();
}

let child = null;
function session() {
  let cookie = "";
  const client = async (path, options = {}) => {
    const response = await fetch(BASE + path, {
      ...options,
      headers: {
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...(cookie ? { cookie } : {}),
        ...(options.headers || {}),
      },
    });
    const set = response.headers.getSetCookie?.() || [];
    if (set.length) cookie = set.map((entry) => entry.split(";")[0]).join("; ");
    const text = await response.text();
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text };
    }
    return { status: response.status, body, contentType: response.headers.get("content-type") || "", text };
  };
  return client;
}

async function startServer() {
  child = spawn("node", ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => {
    const text = String(chunk);
    if (!/ExperimentalWarning|DeprecationWarning/.test(text)) process.stdout.write(`[server] ${text}`);
  });
  for (let i = 0; i < 90; i += 1) {
    try {
      const data = await (await fetch(`${BASE}/api/health`)).json();
      if (data.dbReady) return data;
    } catch {
      /* starting */
    }
    await sleep(500);
  }
  throw new Error("server did not become ready");
}

async function stopServer() {
  if (!child) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await Promise.race([exited, sleep(4000)]);
  child = null;
}

const tokenFrom = (url) =>
  new URL(String(url || "/?token="), "http://x").searchParams.get("token") || "";

async function registerAndVerify(client, email, name) {
  const registered = await client("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: name,
      businessName: `${name} Business`,
      email,
      phone: "+2348000000044",
      country: "Nigeria",
      password,
      confirmPassword: password,
    }),
  });
  if (registered.status !== 201) return registered;
  return client("/api/auth/verify-email", {
    method: "POST",
    body: JSON.stringify({ token: tokenFrom(registered.body.previewUrl) }),
  });
}

const TOKEN_A = `token-a-${stamp}-aaaaaaaaaaaaaaaaaaaaaa`;
const TOKEN_B = `token-b-${stamp}-bbbbbbbbbbbbbbbbbbbbbb`;
const TOKEN_STAFF = `token-staff-${stamp}-cccccccccccccccccc`;

try {
  const health = await startServer();
  check("server reports push configured", health.push?.configured === true, JSON.stringify(health.push));

  /* ---------- PWA assets are actually served as files ---------- */
  const manifest = await session()("/manifest.webmanifest");
  check(
    "manifest is JSON, not the app shell",
    manifest.status === 200 && /manifest\+json|application\/json/.test(manifest.contentType),
    `${manifest.status} ${manifest.contentType}`
  );
  check("manifest launches the dashboard", String(manifest.body.start_url || "").startsWith("/dashboard"), manifest.body.start_url);
  check("manifest is standalone", manifest.body.display === "standalone", manifest.body.display);
  const icons = manifest.body.icons || [];
  check(
    "manifest exposes 192, 512 and maskable icons",
    icons.some((icon) => String(icon.sizes).includes("192")) &&
      icons.some((icon) => String(icon.sizes).includes("512")) &&
      icons.some((icon) => String(icon.purpose || "").includes("maskable")),
    icons.map((icon) => `${icon.sizes}:${icon.purpose || "any"}`).join(" ")
  );

  const worker = await session()("/firebase-messaging-sw.js");
  check(
    "service worker is JavaScript, not HTML",
    worker.status === 200 && /javascript/.test(worker.contentType),
    `${worker.status} ${worker.contentType}`
  );
  check("service worker handles background push and clicks", /onBackgroundMessage/.test(worker.text) && /notificationclick/.test(worker.text));

  const icon = await session()("/pwa-192.png");
  check("install icon is served as an image", icon.status === 200 && /image\/png/.test(icon.contentType), `${icon.status} ${icon.contentType}`);
  const offline = await session()("/offline.html");
  check("offline page is served", offline.status === 200 && /text\/html/.test(offline.contentType), `${offline.status}`);
  const dashboard = await session()("/dashboard");
  check("dashboard route boots the app shell", dashboard.status === 200 && /<div id="root"/.test(dashboard.text), `${dashboard.status}`);

  /* ---------- Public configuration ---------- */
  const publicConfig = await session()("/api/push/public");
  check("public push config is enabled", publicConfig.body.enabled === true, JSON.stringify(publicConfig.body.notes || {}));
  check("public config has every browser key", Boolean(
    publicConfig.body.config?.apiKey &&
      publicConfig.body.config?.appId &&
      publicConfig.body.config?.messagingSenderId &&
      publicConfig.body.config?.projectId &&
      publicConfig.body.vapidKey
  ));
  const publicText = JSON.stringify(publicConfig.body);
  check("public config never exposes the service account", !/private_key|privateKey|client_email|clientEmail/i.test(publicText));

  /* ---------- Customer registration, payment, device registration ---------- */
  const admin = session();
  const adminLogin = await admin("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  check("operator login", adminLogin.status === 200, `${adminLogin.status}`);

  const customerEmail = `push-customer-${stamp}@example.com`;
  const customer = session();
  const verified = await registerAndVerify(customer, customerEmail, "Push Customer");
  check("customer registers and verifies", verified.status === 200, `${verified.status}`);

  const invoice = await customer("/api/subscriptions", {
    method: "POST",
    body: JSON.stringify({ planId: "professional" }),
  });
  const paymentId = invoice.body.payment?.id;
  const verifiedPayment = paymentId
    ? await admin(`/api/admin/payments/${paymentId}/verify`, { method: "POST", body: "{}" })
    : { status: 0 };
  check("customer payment activates the plan", verifiedPayment.status === 200, `${verifiedPayment.status}`);

  const config = await customer("/api/notifications/push/config");
  check("signed-in config is enabled with nothing missing", config.body.enabled === true && (config.body.missing || []).length === 0, JSON.stringify(config.body.missing || []));
  check("signed-in config carries the web keys", Boolean(config.body.config?.apiKey && config.body.config?.appId));

  const first = await customer("/api/notifications/push/devices", {
    method: "POST",
    body: JSON.stringify({ token: TOKEN_A, label: "Customer phone", platform: "android", userAgent: "Android Test" }),
  });
  check("first device registers", first.status === 201 && first.body.devices?.length === 1, `${first.status} ${first.body.devices?.length}`);

  const second = await customer("/api/notifications/push/devices", {
    method: "POST",
    body: JSON.stringify({ token: TOKEN_B, label: "Customer laptop", platform: "web", userAgent: "Desktop Test" }),
  });
  check("a second device is added, not replacing the first", second.status === 201 && second.body.devices?.length === 2, `${second.status} ${second.body.devices?.length}`);

  const again = await customer("/api/notifications/push/devices", {
    method: "POST",
    body: JSON.stringify({ token: TOKEN_A, label: "Customer phone", platform: "android", userAgent: "Android Test" }),
  });
  check("re-registering the same token keeps one row", again.status === 201 && again.body.devices?.length === 2, `${again.status} ${again.body.devices?.length}`);

  const firstDeviceId = first.body.device?.id;
  const removed = await customer(`/api/notifications/push/devices/${firstDeviceId}`, { method: "DELETE" });
  check("a device can be removed", removed.status === 200 && removed.body.devices?.length === 1, `${removed.status} ${removed.body.devices?.length}`);

  const testPush = await customer("/api/notifications/push/test", { method: "POST", body: "{}" });
  check(
    "test push fails honestly with an unusable service account",
    testPush.status === 200 && testPush.body.ok === false && /could not be delivered/i.test(String(testPush.body.message || "")),
    `${testPush.status} ${testPush.body.message || ""}`
  );

  const afterTest = await customer("/api/notifications");
  check("a credential failure does not delete the device", afterTest.body.push?.devices?.length === 1, `${afterTest.body.push?.devices?.length}`);

  const diagnostics = await customer("/api/notifications/push/diagnostics");
  check(
    "diagnostics separates service account and browser config",
    diagnostics.body.serviceAccountConfigured === true &&
      diagnostics.body.webConfigConfigured === true &&
      diagnostics.body.configured === true &&
      diagnostics.body.missing?.length === 0,
    JSON.stringify({ service: diagnostics.body.serviceAccountConfigured, web: diagnostics.body.webConfigConfigured, missing: diagnostics.body.missing })
  );
  check("diagnostics reports the credential check as failed", diagnostics.body.credentials?.ok === false);
  check("diagnostics never returns key material", !/BEGIN (RSA )?PRIVATE KEY|fake-vapid-key|fake-web-api-key/.test(JSON.stringify(diagnostics.body)));

  /* A token that signs into another business moves instead of staying behind. */
  const otherEmail = `push-other-${stamp}@example.com`;
  const other = session();
  const otherVerified = await registerAndVerify(other, otherEmail, "Other Customer");
  check("second customer registers", otherVerified.status === 200, `${otherVerified.status}`);
  const claimed = await other("/api/notifications/push/devices", {
    method: "POST",
    body: JSON.stringify({ token: TOKEN_B, label: "Shared computer", platform: "web", userAgent: "Desktop Test" }),
  });
  check("a token claimed by another account is moved", claimed.status === 201 && claimed.body.devices?.length === 1, `${claimed.status} ${claimed.body.devices?.length}`);
  const customerAfterClaim = await customer("/api/notifications");
  check("the previous account no longer owns the moved token", customerAfterClaim.body.push?.devices?.length === 0, `${customerAfterClaim.body.push?.devices?.length}`);

  /* ---------- Staff invitation + automatic device registration ---------- */
  const staffEmail = `push-staff-${stamp}@example.com`;
  const invite = await customer("/api/staff/invite", {
    method: "POST",
    body: JSON.stringify({ email: staffEmail, fullName: "Push Staff", role: "agent" }),
  });
  const inviteToken = tokenFrom(invite.body.previewUrl);
  check("owner invites a staff member", invite.status === 201 && Boolean(inviteToken), `${invite.status} ${invite.body.error || ""}`);

  const staff = session();
  const accepted = await staff(`/api/staff/invite/${inviteToken}/accept`, {
    method: "POST",
    body: JSON.stringify({ password, fullName: "Push Staff" }),
  });
  check("staff accepts and is signed in", accepted.status === 201 && accepted.body.user?.role === "staff", `${accepted.status} ${accepted.body.user?.role || ""}`);

  const staffConfig = await staff("/api/notifications/push/config");
  check("staff sees the same enabled push config", staffConfig.body.enabled === true, `${staffConfig.status}`);

  const staffDevice = await staff("/api/notifications/push/devices", {
    method: "POST",
    body: JSON.stringify({ token: TOKEN_STAFF, label: "Staff phone", platform: "android", userAgent: "Android Staff" }),
  });
  check("staff device registers automatically", staffDevice.status === 201 && staffDevice.body.devices?.length === 1, `${staffDevice.status} ${staffDevice.body.devices?.length}`);

  const staffCentre = await staff("/api/notifications");
  check("staff notification centre returns the registered device", staffCentre.body.push?.devices?.length === 1, `${staffCentre.body.push?.devices?.length}`);

  /* ---------- Browser helper retires a rotated token ---------- */
  const realFetch = globalThis.fetch;
  const calls = [];
  const store = new Map([["sbd:push:token", `token-old-${stamp}-dddddddddddddddd`]]);
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  try {
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Android 14 Test", platform: "Linux" },
      configurable: true,
    });
  } catch {
    /* Node may lock navigator; the helper still works in a browser */
  }
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || "GET", body: JSON.parse(options.body || "{}") });
    return { ok: true, status: 201, json: async () => ({ devices: [{ id: "device-1" }], message: "Phone notifications are on for this device." }) };
  };
  try {
    const { registerDeviceToken } = await import("../src/lib/push.js");
    const rotated = await registerDeviceToken(`token-new-${stamp}-eeeeeeeeeeeeeeee`, { label: "Test phone" });
    check("rotated token registers", rotated.registered === true, JSON.stringify(rotated));
    check(
      "rotated token removes the previous token first",
      calls.some((call) => call.url.endsWith("/api/notifications/push/devices/remove") && call.body.token === `token-old-${stamp}-dddddddddddddddd`) &&
        calls.some((call) => call.url.endsWith("/api/notifications/push/devices") && call.body.token === `token-new-${stamp}-eeeeeeeeeeeeeeee`),
      calls.map((call) => `${call.method} ${call.url.split("/").slice(-2).join("/")}`).join(", ")
    );
    check("new token is remembered for the next refresh", store.get("sbd:push:token") === `token-new-${stamp}-eeeeeeeeeeeeeeee`, store.get("sbd:push:token") || "missing");
  } finally {
    globalThis.fetch = realFetch;
  }
} catch (error) {
  console.log("FAIL harness —", error.message);
  failures += 1;
} finally {
  await stopServer();
}

console.log(failures === 0 ? "ALL PUSH/PWA SETUP CHECKS PASSED" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
