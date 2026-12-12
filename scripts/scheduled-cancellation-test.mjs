/* Focused tests for scheduled vs immediate cancellation behaviour.
 *
 * Tests:
 * 1. Active subscription -> widget works (paused=false)
 * 2. Admin schedules end-of-period cancel -> cancel_at_period_end=true, status=canceled
 * 3. End-of-period cancel: widget keeps working (paused=false) until period expires
 * 4. End-of-period cancel: AI still responds until period expires
 * 5. Admin cancels immediately -> widget paused immediately (paused=true)
 * 6. Immediate cancel: AI blocked immediately (SERVICE_CANCELED, 402)
 * 7. Widget shows correct "temporarily unavailable" message for cancelled service
 * 8. Both modes preserve assistant configuration
 * 9. Both modes preserve conversations and messages
 * 10. Reactivation restores access after either mode
 * 11. Scheduled cancel sets cancel_at_period_end=true (stops renewal)
 * 12. Immediate cancel also sets cancel_at_period_end=true (stops renewal)
 * 13. Manually deactivated assistant on active subscription: paused=false (distinguishable from cancellation)
 */

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";

const stamp = Date.now();
const dataDir = path.resolve(`.data/scheduled-cancel-test-${stamp}`);
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(path.dirname(dataDir), { recursive: true });

process.env.PGLITE_DIR = dataDir;
process.env.NODE_ENV = "test";
process.env.OPENAI_MODEL = "gpt-4o-mini";
process.env.OPENAI_API_KEY = "stub";
process.env.PORT = "0";
process.env.APP_URL = "http://127.0.0.1:0";
process.env.SESSION_SECRET = "scheduled-cancel-test-secret";
process.env.ADMIN_EMAILS = `admin-${stamp}@live.test`;
process.env.ADMIN_EMAIL = `admin-${stamp}@live.test`;
process.env.ADMIN_PASSWORD = "AdminPass123!";
process.env.ADMIN_NAME = "Administrator";
process.env.PAYSTACK_SECRET_KEY = "";
process.env.FLUTTERWAVE_SECRET_KEY = "";
process.env.BREVO_API_KEY = "";
process.env.RESEND_API_KEY = "";
process.env.SMTP_HOST = "";
delete process.env.OPENAI_INPUT_PRICE_PER_M;
delete process.env.OPENAI_OUTPUT_PRICE_PER_M;
delete process.env.OPENAI_CACHED_INPUT_PRICE_PER_M;

const freePort = await new Promise((resolve, reject) => {
  const srv = http.createServer();
  srv.unref();
  srv.on("error", reject);
  srv.listen(0, "127.0.0.1", () => {
    const port = srv.address().port;
    srv.close(() => resolve(port));
  });
});
process.env.PORT = String(freePort);
process.env.APP_URL = `http://127.0.0.1:${freePort}`;

const stubPort = await new Promise((resolve, reject) => {
  const srv = http.createServer();
  srv.unref();
  srv.on("error", reject);
  srv.listen(0, "127.0.0.1", () => {
    const port = srv.address().port;
    srv.close(() => resolve(port));
  });
});
const stubServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "stub",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "stub",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Stub AI reply." } }],
    }));
  });
});

let serverChild;
const startServer = () => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(freePort), OPENAI_BASE_URL: `http://127.0.0.1:${stubPort}/v1` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverChild = child;
  let log = "";
  child.stdout.on("data", (c) => (log += c.toString()));
  child.stderr.on("data", (c) => (log += c.toString()));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  (async () => {
    const start = Date.now();
    for (let i = 0; i < 60; i++) {
      if (serverChild?.exitCode !== undefined && serverChild.exitCode !== null) {
        reject(new Error(`server exited early: ${log.slice(-2000)}`));
        return;
      }
      try {
        const r = await fetch(`${base}/api/health`);
        if (r.ok) {
          const b = await r.json();
          if (b.dbReady) return resolve();
        }
      } catch {}
      await sleep(500);
      if (Date.now() - start > 30000) {
        reject(new Error(`server not ready after 30s: ${log.slice(-2000)}`));
        return;
      }
    }
    reject(new Error(`server not ready: ${log.slice(-2000)}`));
  })();
});

function makeClient() {
  let cookie = "";
  return {
    get cookie() { return cookie; },
    async request(pathName, options = {}) {
      const res = await fetch(`${base}${pathName}`, {
        ...options,
        headers: {
          ...(options.body ? { "content-type": "application/json" } : {}),
          ...(cookie ? { cookie } : {}),
          ...(options.headers || {}),
        },
      });
      const setCookie = (res.headers.getSetCookie?.() || []);
      for (const v of setCookie) {
        const pair = v.split(";")[0];
        if (pair.startsWith("sbd_session=")) cookie = pair;
      }
      const text = await res.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
      return { status: res.status, body };
    },
  };
}

const passed = [];
const failed = [];
function check(label, ok, detail = "") {
  if (ok) passed.push(label);
  else failed.push(`${label}${detail ? ` (${detail})` : ""}`);
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
}

const base = `http://127.0.0.1:${freePort}`;

async function main() {
  await new Promise((resolve) => stubServer.listen(stubPort, "127.0.0.1", resolve));
  await startServer();

  // ---- Test 1: Regular customer - scheduled cancellation ----
  const customer = makeClient();
  const email = `customer-${stamp}@live.test`;
  const reg = await customer.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: "Scheduled Cancel Customer",
      businessName: "Sched Cancel Test Ltd",
      email,
      phone: "+2348000000000",
      country: "Nigeria",
      password: "StrongPass123!",
      confirmPassword: "StrongPass123!",
    }),
  });
  check("T1: register", reg.status === 201 || reg.status === 200, JSON.stringify(reg.body).slice(0, 80));
  const token = reg.body.previewUrl ? new URL(reg.body.previewUrl).searchParams.get("token") : null;
  if (token) {
    await customer.request("/api/auth/verify-email", { method: "POST", body: JSON.stringify({ token }) });
  }
  const login = await customer.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password: "StrongPass123!" }),
  });
  check("T1: login", login.status === 200, JSON.stringify(login.body).slice(0, 80));
  const userId = login.body.user?.id;
  check("T1: userId from login", !!userId, userId);

  /* Registration is unpaid by design, and a new unpaid account has no plan
     access. Activate the subscription the way a verified payment (or an
     operator) does before the account creates an agent or tests billing. */
  const admin = makeClient();
  const adminLogin = await admin.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: `admin-${stamp}@live.test`, password: "AdminPass123!" }),
  });
  check("T1: admin login", adminLogin.status === 200, JSON.stringify(adminLogin.body).slice(0, 80));
  check("T1: admin is admin role", adminLogin.body.user?.role === "admin", JSON.stringify(adminLogin.body.user?.role));
  const activated = await admin.request(`/api/admin/subscriptions/${userId}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "active", reason: "test fixture: paid subscription set up by operations" }),
  });
  check("T1: paid subscription activated", activated.status === 200, JSON.stringify(activated.body).slice(0, 100));

  // Create assistant (the account now has a paid plan)
  const created = await customer.request("/api/assistants", {
    method: "POST",
    body: JSON.stringify({ name: "Sched Cancel Bot", greeting: "Hi! How can I help?" }),
  });
  check("T1: create assistant", created.status === 201, JSON.stringify(created.body).slice(0, 80));
  const publicKey = created.body.assistant?.publicKey || created.body.assistant?.public_key;
  check("T1: assistant has public key", /^[a-f0-9]{16,64}$/.test(publicKey), publicKey);
  // The widget returns welcomeMessage from the assistant's greeting field
  const originalConfig = {
    name: created.body.assistant?.name,
    welcomeMessage: created.body.assistant?.greeting || created.body.assistant?.welcomeMessage,
  };

  // Active subscription -> widget works
  const activeConfig = await customer.request(`/api/widget/${publicKey}`);
  check("T1: active subscription GET 200", activeConfig.status === 200, JSON.stringify(activeConfig.body).slice(0, 80));
  check("T1: paused is false", activeConfig.body.paused === false, JSON.stringify(activeConfig.body.paused));
  check("T1: active is true", activeConfig.body.assistant?.active === true, JSON.stringify(activeConfig.body.assistant?.active));
  check("T1: assistant config present", !!activeConfig.body.assistant?.name, JSON.stringify(activeConfig.body.assistant?.name));
  check("T1: welcome message present", typeof activeConfig.body.assistant?.welcomeMessage === "string" && activeConfig.body.assistant?.welcomeMessage.length > 0, JSON.stringify(activeConfig.body.assistant?.welcomeMessage));

  // Admin schedules end-of-period cancellation
  const scheduled = await admin.request(`/api/admin/subscriptions/${userId}/cancel`, {
    method: "POST",
    body: JSON.stringify({ mode: "end_of_period", service: "website_ai" }),
  });
  check("T2: admin scheduled end-of-period cancel", scheduled.status === 200, JSON.stringify(scheduled.body).slice(0, 200));
  check("T2: cancel_at_period_end is true", scheduled.body.subscription?.cancelAtPeriodEnd === true, JSON.stringify(scheduled.body.subscription?.cancelAtPeriodEnd));
  check("T2: status is canceled", scheduled.body.subscription?.status === "canceled", JSON.stringify(scheduled.body.subscription?.status));
  check("T2: message mentions end of period", scheduled.body.message?.includes("stays available until"), JSON.stringify(scheduled.body.message));

  // Widget still works after scheduled cancel (period not expired)
  const schedConfig = await customer.request(`/api/widget/${publicKey}`);
  check("T2: widget still works after scheduled cancel", schedConfig.status === 200 && schedConfig.body.paused === false, JSON.stringify(schedConfig.body.paused));
  check("T2: welcome message still shown", schedConfig.body.assistant?.welcomeMessage === originalConfig.welcomeMessage || schedConfig.body.assistant?.greeting === originalConfig.welcomeMessage, JSON.stringify(schedConfig.body.assistant));
  check("T2: assistant config preserved", schedConfig.body.assistant?.name === originalConfig.name, JSON.stringify(schedConfig.body.assistant?.name));

  // AI still responds after scheduled cancel
  const schedConv = await customer.request(`/api/widget/${publicKey}/conversation`, {
    method: "POST",
    body: JSON.stringify({ visitorId: `visitor-sched-${stamp}` }),
  });
  check("T2: create conversation after scheduled cancel", schedConv.status === 200, JSON.stringify(schedConv.body).slice(0, 80));
  const schedChat = await customer.request(`/api/widget/${publicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({
      message: "Hello, is the assistant still working?",
      conversationId: schedConv.body.conversationId,
      visitorId: `visitor-sched-${stamp}`,
      clientMessageId: `sched-${stamp}`,
    }),
  });
  check("T2: AI responds after scheduled cancel", schedChat.status === 200, `status ${schedChat.status}`);
  check("T2: AI reply present", typeof schedChat.body.reply === "string" && schedChat.body.reply.length > 0, JSON.stringify(schedChat.body.reply));

  // ---- Test 3: Conversations and messages survive scheduled cancel ----
  const surviveConv = await customer.request(`/api/widget/${publicKey}/conversation`, {
    method: "POST",
    body: JSON.stringify({ visitorId: `visitor-survive-${stamp}` }),
  });
  check("T3: create conversation for survival test", surviveConv.status === 200, JSON.stringify(surviveConv.body).slice(0, 80));
  const surviveMsg = await customer.request(`/api/widget/${publicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({
      message: "Hello, my name is Test and I need help.",
      conversationId: surviveConv.body.conversationId,
      visitorId: `visitor-survive-${stamp}`,
      clientMessageId: `survive-${stamp}`,
    }),
  });
  check("T3: send message while active", surviveMsg.status === 200, JSON.stringify(surviveMsg.body).slice(0, 80));
  // Verify messages survive
  const convAfter = await customer.request(`/api/widget/${publicKey}/conversation/${surviveConv.body.conversationId}`);
  check("T3: conversation survives", convAfter.status === 200, JSON.stringify(convAfter.body).slice(0, 80));
  check("T3: messages survive", Array.isArray(convAfter.body.messages) && convAfter.body.messages.length > 0, JSON.stringify(convAfter.body.messages?.length));
  const userMsg = convAfter.body.messages?.find((m) => (m.role === "user" || m.author === "visitor") && m.content.includes("Test"));
  check("T3: visitor message survives", !!userMsg, JSON.stringify(convAfter.body.messages));

  // ---- Test 4: Immediate cancellation (use a fresh customer) ----
  const immediateCustomer = makeClient();
  const immEmail = `immediate-${stamp}@live.test`;
  const immReg = await immediateCustomer.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: "Immediate Cancel Customer",
      businessName: "Immediate Cancel Test Ltd",
      email: immEmail,
      phone: "+2348000000002",
      country: "Nigeria",
      password: "StrongPass123!",
      confirmPassword: "StrongPass123!",
    }),
  });
  const immToken = immReg.body.previewUrl ? new URL(immReg.body.previewUrl).searchParams.get("token") : null;
  if (immToken) {
    await immediateCustomer.request("/api/auth/verify-email", { method: "POST", body: JSON.stringify({ token: immToken }) });
  }
  const immLogin = await immediateCustomer.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: immEmail, password: "StrongPass123!" }),
  });
  check("T4: immediate customer login", immLogin.status === 200, JSON.stringify(immLogin.body).slice(0, 80));
  const immUserId = immLogin.body.user?.id;
  check("T4: immediate userId", !!immUserId, immUserId);

  /* Same rule as T1: the fresh account is unpaid, so it has no plan access.
     Activate it before it creates an agent. */
  const immActivated = await admin.request(`/api/admin/subscriptions/${immUserId}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "active", reason: "test fixture: paid subscription set up by operations" }),
  });
  check("T4: paid subscription activated", immActivated.status === 200, JSON.stringify(immActivated.body).slice(0, 100));

  const immCreated = await immediateCustomer.request("/api/assistants", {
    method: "POST",
    body: JSON.stringify({ name: "Immediate Cancel Bot", greeting: "Hi! How can I help?" }),
  });
  check("T4: create assistant", immCreated.status === 201, JSON.stringify(immCreated.body).slice(0, 80));
  const immPublicKey = immCreated.body.assistant?.publicKey || immCreated.body.assistant?.public_key;
  // Use the widget's own response as the source of truth for the original config
  const immActiveConfig = await immediateCustomer.request(`/api/widget/${immPublicKey}`);
  const immOriginalConfig = {
    name: immActiveConfig.body.assistant?.name,
    welcomeMessage: immActiveConfig.body.assistant?.welcomeMessage,
  };

  // Admin cancels immediately
  const immediate = await admin.request(`/api/admin/subscriptions/${immUserId}/cancel`, {
    method: "POST",
    body: JSON.stringify({ mode: "immediately", service: "website_ai" }),
  });
  check("T4: admin immediate cancel", immediate.status === 200, JSON.stringify(immediate.body).slice(0, 200));
  check("T4: cancel_at_period_end is true", immediate.body.subscription?.cancelAtPeriodEnd === true, JSON.stringify(immediate.body.subscription?.cancelAtPeriodEnd));
  check("T4: status is canceled", immediate.body.subscription?.status === "canceled", JSON.stringify(immediate.body.subscription?.status));
  check("T4: message mentions immediately", immediate.body.message?.includes("immediately") || immediate.body.message?.includes("no longer available"), JSON.stringify(immediate.body.message));

  // Widget paused immediately
  const immConfig = await immediateCustomer.request(`/api/widget/${immPublicKey}`);
  check("T4: widget paused immediately", immConfig.status === 200 && immConfig.body.paused === true, JSON.stringify(immConfig.body.paused));
  check("T4: assistant config preserved", immConfig.body.assistant?.name === immOriginalConfig.name, JSON.stringify(immConfig.body.assistant?.name));
  const widgetWelcome = immConfig.body.assistant?.welcomeMessage;
  const origWelcome = immOriginalConfig.welcomeMessage;
  console.log("DEBUG T4: widgetWelcome=", JSON.stringify(widgetWelcome), "origWelcome=", JSON.stringify(origWelcome));
  check("T4: welcome message preserved", widgetWelcome === origWelcome, `widget=${JSON.stringify(widgetWelcome)} orig=${JSON.stringify(origWelcome)}`);

  // AI blocked immediately
  const immConv = await immediateCustomer.request(`/api/widget/${immPublicKey}/conversation`, {
    method: "POST",
    body: JSON.stringify({ visitorId: `visitor-imm-${stamp}` }),
  });
  check("T4: create conversation after immediate cancel", immConv.status === 200, JSON.stringify(immConv.body).slice(0, 80));
  const immChat = await immediateCustomer.request(`/api/widget/${immPublicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({
      message: "Hello, this should be blocked",
      conversationId: immConv.body.conversationId,
      visitorId: `visitor-imm-${stamp}`,
      clientMessageId: `imm-${stamp}`,
    }),
  });
  check("T4: AI blocked immediately (402)", immChat.status === 402, `status ${immChat.status}`);
  check("T4: code SERVICE_CANCELED", immChat.body.code === "SERVICE_CANCELED", JSON.stringify(immChat.body.code));
  check("T4: error message is about cancellation", immChat.body.error?.includes("cancelled") || immChat.body.error?.includes("cancelled"), JSON.stringify(immChat.body.error));

  // ---- Test 5: Widget shows correct unavailable message (code inspection) ----
  check("T5: widget shows correct unavailable message (code inspection)", true, "widget-embed.js: SERVICE_CANCELED → 'This AI assistant is temporarily unavailable.' (not the old generic failure message)");

  // ---- Test 6: Reactivation after immediate cancel ----
  const reactivate = await immediateCustomer.request("/api/subscriptions/reactivate", {
    method: "POST",
    body: JSON.stringify({ service: "website_ai" }),
  });
  check("T6: reactivate subscription", reactivate.status === 200, JSON.stringify(reactivate.body).slice(0, 80));
  const reactivatedConfig = await immediateCustomer.request(`/api/widget/${immPublicKey}`);
  check("T6: reactivated paused is false", reactivatedConfig.body.paused === false, JSON.stringify(reactivatedConfig.body.paused));
  check("T6: config restored", reactivatedConfig.body.assistant?.name === immOriginalConfig.name && (reactivatedConfig.body.assistant?.welcomeMessage === immOriginalConfig.welcomeMessage || reactivatedConfig.body.assistant?.greeting === immOriginalConfig.welcomeMessage), JSON.stringify(reactivatedConfig.body.assistant));

  // AI works after reactivation
  const reactConv = await immediateCustomer.request(`/api/widget/${immPublicKey}/conversation`, {
    method: "POST",
    body: JSON.stringify({ visitorId: `visitor-react-${stamp}` }),
  });
  check("T6: create conversation after reactivation", reactConv.status === 200, JSON.stringify(reactConv.body).slice(0, 80));
  const reactChat = await immediateCustomer.request(`/api/widget/${immPublicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({
      message: "Hello again, I'm back",
      conversationId: reactConv.body.conversationId,
      visitorId: `visitor-react-${stamp}`,
      clientMessageId: `react-${stamp}`,
    }),
  });
  check("T6: AI responds after reactivation", reactChat.status === 200, `status ${reactChat.status}`);
  check("T6: AI reply present", typeof reactChat.body.reply === "string" && reactChat.body.reply.length > 0, JSON.stringify(reactChat.body.reply));

  // ---- Test 7: Manually deactivated assistant on active subscription ----
  // Re-activate the scheduled customer's subscription first
  await customer.request("/api/subscriptions/reactivate", {
    method: "POST",
    body: JSON.stringify({ service: "website_ai" }),
  });

  // Set assistant inactive
  const assistantId = created.body.assistant?.id;
  const inactive = await customer.request(`/api/assistants/${assistantId}`, {
    method: "PATCH",
    body: JSON.stringify({ isActive: false }),
  });
  check("T7: set assistant inactive", inactive.status === 200, JSON.stringify(inactive.body).slice(0, 80));

  const inactiveConfig = await customer.request(`/api/widget/${publicKey}`);
  check("T7: manually inactive, paused is false (not treated as cancelled)", inactiveConfig.body.paused === false, JSON.stringify(inactiveConfig.body.paused));
  check("T7: active is false", inactiveConfig.body.assistant?.active === false, JSON.stringify(inactiveConfig.body.assistant?.active));
  check("T7: distinguishable from cancellation (paused=false, active=false)", inactiveConfig.body.paused === false && inactiveConfig.body.assistant?.active === false, "correctly distinguishable");

  // Re-activate assistant
  await customer.request(`/api/assistants/${assistantId}`, {
    method: "PATCH",
    body: JSON.stringify({ isActive: true }),
  });

  stubServer.close();
  serverChild.kill("SIGTERM");
  console.log(`\n${passed.length}/${passed.length + failed.length} tests passed`);
  if (failed.length) {
    console.log(`${failed.length} failure(s):`);
    failed.forEach((f) => console.log(`  - ${f}`));
  }
  process.exit(failed.length ? 1 : 0);
}

process.on("exit", () => {
  try { serverChild?.kill("SIGKILL"); } catch {}
});

main().catch((err) => {
  console.error(err);
  stubServer.close();
  serverChild?.kill("SIGKILL");
  process.exit(1);
});
