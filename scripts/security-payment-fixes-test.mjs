/* Focused checks for the backend security, subscription, payment and staff
 * fixes made in this phase.
 *
 * Everything runs against a real booted server with a throwaway PGlite
 * database. Two local stubs are used:
 *   - an OpenAI-compatible endpoint, so AI access can be exercised without a
 *     real key or any spend;
 *   - a Resend-compatible endpoint, so the exact recipient and body of every
 *     outgoing email can be inspected instead of assumed.
 *
 * Covered here:
 *   1. An unpaid registration cannot use AI (widget, dashboard, direct API).
 *   2. A verified payment activates access; config and history are preserved.
 *   3. Payment confirmation goes to the paying customer's registered email —
 *      not the business support inbox or the operator.
 *   4. Repeated verification sends no second confirmation and adds no credits.
 *   5. Receipt: unauthenticated 401, another customer 404, owner 200, with the
 *      right reference, amount, status and plan.
 *   6. Scheduled cancellation keeps access until the paid period ends.
 *   7. Immediate cancellation blocks AI at once.
 *   8. Admin deactivation blocks AI; admin reactivation restores it.
 *   9. Staff cannot read owner billing/team, and writes only their own prefs.
 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";

const stamp = Date.now();
const dataDir = path.resolve(`.data/security-fixes-test-${stamp}`);
fs.rmSync(dataDir, { recursive: true, force: true });

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });

const appPort = await freePort();
const aiPort = await freePort();
const mailPort = await freePort();
const base = `http://127.0.0.1:${appPort}`;

/* ---------- AI stub ---------- */
const aiServer = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "stub",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "stub",
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        choices: [
          { index: 0, finish_reason: "stop", message: { role: "assistant", content: "Stub AI reply." } },
        ],
      })
    );
  });
});
await new Promise((resolve) => aiServer.listen(aiPort, "127.0.0.1", resolve));

/* ---------- Email sink ---------- */
const mailbox = [];
const mailServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    try {
      mailbox.push(JSON.parse(body));
    } catch {
      mailbox.push({ raw: body });
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: `mail-${mailbox.length}` }));
  });
});
await new Promise((resolve) => mailServer.listen(mailPort, "127.0.0.1", resolve));

const env = {
  ...process.env,
  PGLITE_DIR: dataDir,
  NODE_ENV: "test",
  PORT: String(appPort),
  APP_URL: base,
  SESSION_SECRET: `security-fixes-${stamp}`,
  ADMIN_EMAIL: `ops-${stamp}@sbd.test`,
  ADMIN_PASSWORD: "OperatorPass123!",
  ADMIN_NAME: "Operations",
  ADMIN_EMAILS: `ops-${stamp}@sbd.test`,
  OPENAI_API_KEY: "stub",
  OPENAI_MODEL: "gpt-4o-mini",
  OPENAI_BASE_URL: `http://127.0.0.1:${aiPort}/v1`,
  RESEND_API_KEY: "sink",
  RESEND_API_URL: `http://127.0.0.1:${mailPort}/emails`,
  BREVO_API_KEY: "",
  SMTP_HOST: "",
  PAYSTACK_SECRET_KEY: "",
  FLUTTERWAVE_SECRET_KEY: "",
  PAYMENT_ACCOUNT_NAME: "SBD Solutions Ltd",
  PAYMENT_ACCOUNT_NUMBER: "0123456789",
  PAYMENT_BANK_NAME: "Test Bank",
};
delete env.OPENAI_INPUT_PRICE_PER_M;
delete env.OPENAI_OUTPUT_PRICE_PER_M;
delete env.OPENAI_CACHED_INPUT_PRICE_PER_M;

let server;
let serverLog = "";
async function startServer() {
  server = spawn(process.execPath, ["server/index.js"], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (c) => (serverLog += c.toString()));
  server.stderr.on("data", (c) => (serverLog += c.toString()));
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok && (await response.json()).dbReady) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`server did not become ready: ${serverLog.slice(-2000)}`);
}

function session() {
  let cookie = "";
  return {
    get cookie() {
      return cookie;
    },
    async request(pathName, options = {}) {
      const response = await fetch(`${base}${pathName}`, {
        ...options,
        headers: {
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
          ...(options.headers || {}),
        },
      });
      const set = response.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0];
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { text };
      }
      return { status: response.status, body, text, headers: response.headers };
    },
  };
}

const results = [];
function check(label, condition, detail = "") {
  const ok = Boolean(condition);
  results.push({ label, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${String(detail).slice(0, 220)}` : ""}`);
}

const emailsTo = (address) =>
  mailbox.filter((mail) =>
    (Array.isArray(mail.to) ? mail.to : [mail.to]).some(
      (value) => String(value || "").toLowerCase() === String(address).toLowerCase()
    )
  );
const emailsWithSubject = (fragment) =>
  mailbox.filter((mail) => String(mail.subject || "").toLowerCase().includes(fragment.toLowerCase()));

async function registerAndLogin(client, { fullName, businessName, email, password = "StrongPass123!" }) {
  const registered = await client.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName,
      businessName,
      email,
      phone: "+2348000000000",
      country: "Nigeria",
      password,
      confirmPassword: password,
    }),
  });
  check(`register ${email}`, registered.status === 201, `HTTP ${registered.status}`);
  /* With a mail provider configured the verification link is only in the
     message; read it from the sink so the real flow is exercised. */
  let token = registered.body.previewUrl
    ? new URL(registered.body.previewUrl).searchParams.get("token")
    : null;
  if (!token) {
    for (let i = 0; i < 20 && !token; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const mail = emailsTo(email).find((item) => /verify/i.test(item.subject || ""));
      const match = String(mail?.text || "").match(/token=([a-f0-9]{32,})/i);
      if (match) token = match[1];
    }
  }
  if (token) {
    await client.request("/api/auth/verify-email", {
      method: "POST",
      body: JSON.stringify({ token }),
    });
  }
  const login = await client.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  check(`login ${email}`, login.status === 200, `HTTP ${login.status} ${login.body.error || ""}`);
  return login.body.user;
}

try {
  await startServer();

  const operator = session();
  const customer = session();
  const other = session();

  const operatorLogin = await operator.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }),
  });
  check("operator can sign in", operatorLogin.status === 200 && operatorLogin.body.user?.role === "admin");

  const customerEmail = `paying-${stamp}@customer.test`;
  const customerUser = await registerAndLogin(customer, {
    fullName: "Paying Customer",
    businessName: "Paying Business",
    email: customerEmail,
  });
  const otherUser = await registerAndLogin(other, {
    fullName: "Other Customer",
    businessName: "Other Business",
    email: `other-${stamp}@customer.test`,
  });

  /* The support inbox is deliberately pointed at the operator's address. The
     old bug sent the payment confirmation here instead of to the customer. */
  await customer.request("/api/business", {
    method: "PUT",
    body: JSON.stringify({ name: "Paying Business", supportEmail: env.ADMIN_EMAIL }),
  });

  /* An unpaid account has no agent seats by design, so the fixture briefly
     activates the plan to create the assistant, then returns it to a lapsed
     state before testing that AI access is refused. */
  await operator.request(`/api/admin/subscriptions/${customerUser.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "active", reason: "test fixture: create the assistant before the access checks" }),
  });
  const assistant = await customer.request("/api/assistants", {
    method: "POST",
    body: JSON.stringify({ name: "Website Assistant", greeting: "Hello! How can I help?" }),
  });
  await operator.request(`/api/admin/subscriptions/${customerUser.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired" }),
  });
  const assistantId = assistant.body.assistant?.id;
  const publicKey = assistant.body.assistant?.publicKey || assistant.body.assistant?.public_key;
  check("assistant created", assistant.status === 201 && Boolean(publicKey), `HTTP ${assistant.status}`);

  /* ---------- 1. unpaid account has no AI access ---------- */
  const unpaidWidget = await customer.request(`/api/widget/${publicKey}`);
  check("no active plan: widget reports paused", unpaidWidget.body.paused === true, JSON.stringify(unpaidWidget.body.paused));

  const unpaidChat = await customer.request(`/api/widget/${publicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({ message: "Hello there", visitorId: "visitor-unpaid-1" }),
  });
  check(
    "no active plan: direct widget chat refused",
    unpaidChat.status === 402 && ["SUBSCRIPTION_INACTIVE", "AI_DISABLED"].includes(unpaidChat.body.code),
    `HTTP ${unpaidChat.status} ${unpaidChat.body.code || unpaidChat.body.error || ""}`
  );

  const unpaidDashboardChat = await customer.request(`/api/assistants/${assistantId}/chat`, {
    method: "POST",
    body: JSON.stringify({ message: "Hello from the dashboard" }),
  });
  check(
    "no active plan: dashboard AI refused",
    [402, 403].includes(unpaidDashboardChat.status) && ["SUBSCRIPTION_INACTIVE", "AI_DISABLED"].includes(unpaidDashboardChat.body.code),
    `HTTP ${unpaidDashboardChat.status} ${unpaidDashboardChat.body.code || ""}`
  );

  /* ---------- 2. invoice, verification, confirmation email ---------- */
  const invoice = await customer.request("/api/subscriptions", {
    method: "POST",
    body: JSON.stringify({ planId: "professional" }),
  });
  const paymentId = invoice.body.payment?.id;
  const reference = invoice.body.payment?.reference;
  check("invoice created for a bank transfer", invoice.status === 201 && Boolean(paymentId), `HTTP ${invoice.status} ${invoice.body.error || ""}`);
  check("invoice has a reference", /^SBD-/.test(String(reference || "")), reference);

  const pendingReceipt = await customer.request(`/api/subscriptions/payments/${paymentId}/receipt`);
  check("owner can open a pending invoice receipt", pendingReceipt.status === 200 && pendingReceipt.text.includes(reference), `HTTP ${pendingReceipt.status}`);

  mailbox.length = 0;
  const verified = await operator.request(`/api/admin/payments/${paymentId}/verify`, {
    method: "POST",
    body: "{}",
  });
  check("operator verifies the payment", verified.status === 200, `HTTP ${verified.status} ${verified.body.error || ""}`);

  await new Promise((resolve) => setTimeout(resolve, 400));
  const customerConfirmations = emailsTo(customerEmail).filter((mail) =>
    /payment confirmed/i.test(mail.subject || "")
  );
  const adminCopies = emailsTo(env.ADMIN_EMAIL).filter((mail) =>
    /payment received/i.test(mail.subject || "")
  );
  check("payment confirmation reaches the customer's registered email", customerConfirmations.length === 1, `${customerConfirmations.length} message(s)`);
  check(
    "payment confirmation is not sent to the support/operator address as the customer copy",
    !emailsTo(env.ADMIN_EMAIL).some((mail) => /payment confirmed/i.test(mail.subject || "")),
    env.ADMIN_EMAIL
  );
  check("operator still receives their separate payment alert", adminCopies.length === 1, `${adminCopies.length} message(s)`);
  const confirmationText = String(customerConfirmations[0]?.text || "");
  check("confirmation states the amount", confirmationText.includes("USD 35.00"), confirmationText.slice(0, 120));
  check("confirmation includes the transaction reference", confirmationText.includes(reference), reference);
  check("confirmation includes the payment date", /Payment date: \d{4}-\d{2}-\d{2}/.test(confirmationText));
  check("confirmation includes the payment status", /Payment status: Paid/i.test(confirmationText));
  check("confirmation names the plan", /Professional/i.test(confirmationText));

  /* Repeated verification must not send a second confirmation or add credits. */
  const beforeRepeat = await customer.request("/api/usage");
  const repeat = await operator.request(`/api/admin/payments/${paymentId}/verify`, {
    method: "POST",
    body: "{}",
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const repeatCount = emailsTo(customerEmail).filter((mail) => /payment confirmed/i.test(mail.subject || "")).length;
  const afterRepeat = await customer.request("/api/usage");
  check(
    "repeated verification is idempotent and reports the plan is up to date",
    repeat.status === 200 && /already verified|up to date/i.test(repeat.body?.message || ""),
    `HTTP ${repeat.status} ${repeat.body?.message || ""}`
  );
  check("repeated verification sends no second confirmation", repeatCount === 1, `${repeatCount} message(s)`);
  check(
    "repeated verification does not change the credit balance",
    beforeRepeat.body.credits?.used === afterRepeat.body.credits?.used &&
      beforeRepeat.body.credits?.allowance === afterRepeat.body.credits?.allowance,
    `${JSON.stringify(beforeRepeat.body.credits)} vs ${JSON.stringify(afterRepeat.body.credits)}`
  );

  /* ---------- 3. paid access works ---------- */
  const paidWidget = await customer.request(`/api/widget/${publicKey}`);
  check("paid subscription: widget is available", paidWidget.body.paused === false, JSON.stringify(paidWidget.body.paused));
  const paidChat = await customer.request(`/api/widget/${publicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({ message: "I need a website", visitorId: "visitor-paid-1" }),
  });
  check("paid subscription: widget AI answers", paidChat.status === 200 && /Stub AI reply/.test(String(paidChat.body.reply || "")), `HTTP ${paidChat.status}`);
  const paidDashboard = await customer.request(`/api/assistants/${assistantId}/chat`, {
    method: "POST",
    body: JSON.stringify({ message: "Hello from the dashboard" }),
  });
  check("paid subscription: dashboard AI answers", paidDashboard.status === 200, `HTTP ${paidDashboard.status} ${paidDashboard.body.error || ""}`);

  /* ---------- 4. receipt access control ---------- */
  const anonymousReceipt = await fetch(`${base}/api/subscriptions/payments/${paymentId}/receipt`);
  check("anonymous receipt request is refused, not a server error", anonymousReceipt.status === 401, `HTTP ${anonymousReceipt.status}`);
  const foreignReceipt = await other.request(`/api/subscriptions/payments/${paymentId}/receipt`);
  check("another customer cannot read this receipt", foreignReceipt.status === 404, `HTTP ${foreignReceipt.status}`);
  const ownerReceipt = await customer.request(`/api/subscriptions/payments/${paymentId}/receipt`);
  const receiptHtml = ownerReceipt.text;
  check("owner receipt renders", ownerReceipt.status === 200 && receiptHtml.includes("<!doctype html>"), `HTTP ${ownerReceipt.status}`);
  check("receipt shows the reference", receiptHtml.includes(reference));
  check("receipt shows the amount", receiptHtml.includes("USD 35.00"));
  check("receipt shows the paid status", /Status:\s*paid/i.test(receiptHtml));
  check("receipt shows the plan", /Professional/i.test(receiptHtml));
  check("receipt shows the customer's own business", receiptHtml.includes("Paying Business"));
  check(
    "receipt prints no invented sbd.solutions address",
    !/support@sbd\.solutions/i.test(receiptHtml) && !/@sbd\.solutions\b/i.test(receiptHtml),
    receiptHtml.match(/[^\s<]+@sbd\.solutions/gi)?.join(", ") || "none"
  );
  check(
    "receipt prints the business contact address",
    receiptHtml.includes("sbdiam.solutions@gmail.com"),
    receiptHtml.match(/SBD Solutions · ([^<]+)/)?.[1] || "no contact line"
  );
  const foreignVerify = await other.request(`/api/subscriptions/payments/${paymentId}/verify`, { method: "POST", body: "{}" });
  check("another customer cannot verify this payment", foreignVerify.status === 404, `HTTP ${foreignVerify.status}`);

  /* ---------- 5. scheduled vs immediate cancellation ---------- */
  const scheduled = await customer.request("/api/subscriptions/cancel", {
    method: "POST",
    body: JSON.stringify({ mode: "end_of_period" }),
  });
  check("scheduled cancellation accepted", scheduled.status === 200, `HTTP ${scheduled.status} ${scheduled.body.error || ""}`);
  const scheduledWidget = await customer.request(`/api/widget/${publicKey}`);
  check("scheduled cancellation keeps paid access", scheduledWidget.body.paused === false, JSON.stringify(scheduledWidget.body.paused));
  const scheduledChat = await customer.request(`/api/widget/${publicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({ message: "Still here", visitorId: "visitor-scheduled-1" }),
  });
  check("scheduled cancellation: AI still answers before expiry", scheduledChat.status === 200, `HTTP ${scheduledChat.status}`);

  const immediate = await customer.request("/api/subscriptions/cancel", {
    method: "POST",
    body: JSON.stringify({ mode: "immediately" }),
  });
  check("immediate cancellation accepted", immediate.status === 200, `HTTP ${immediate.status} ${immediate.body.error || ""}`);
  const immediateWidget = await customer.request(`/api/widget/${publicKey}`);
  check("immediate cancellation pauses the widget", immediateWidget.body.paused === true, JSON.stringify(immediateWidget.body.paused));
  const immediateChat = await customer.request(`/api/widget/${publicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({ message: "Can you still answer?", visitorId: "visitor-immediate-1" }),
  });
  check(
    "immediate cancellation blocks AI at once",
    immediateChat.status === 402 && immediateChat.body.code === "SERVICE_CANCELED",
    `HTTP ${immediateChat.status} ${immediateChat.body.code || ""}`
  );

  const reactivated = await customer.request("/api/subscriptions/reactivate", {
    method: "POST",
    body: JSON.stringify({ service: "website_ai" }),
  });
  check("reactivation accepted", reactivated.status === 200, `HTTP ${reactivated.status} ${reactivated.body.error || ""}`);
  const afterReactivate = await customer.request(`/api/widget/${publicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({ message: "Welcome back", visitorId: "visitor-reactivated-1" }),
  });
  check("reactivation restores AI access", afterReactivate.status === 200, `HTTP ${afterReactivate.status}`);
  const configAfter = await customer.request("/api/assistants");
  const storedAssistant = (configAfter.body.assistants || []).find((row) => row.id === assistantId);
  check("reactivation preserves the existing assistant configuration", Boolean(storedAssistant) && storedAssistant.name === "Website Assistant", storedAssistant?.name);

  /* ---------- 6. administrator deactivation and reactivation ---------- */
  const deactivated = await operator.request(`/api/admin/subscriptions/${customerUser.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired" }),
  });
  check("operator can deactivate the subscription", deactivated.status === 200, `HTTP ${deactivated.status} ${deactivated.body.error || ""}`);
  const blockedChat = await customer.request(`/api/widget/${publicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({ message: "Blocked?", visitorId: "visitor-blocked-1" }),
  });
  check(
    "administrator deactivation blocks AI immediately",
    blockedChat.status === 402 && blockedChat.body.code === "SUBSCRIPTION_INACTIVE",
    `HTTP ${blockedChat.status} ${blockedChat.body.code || ""}`
  );

  const restored = await operator.request(`/api/admin/subscriptions/${customerUser.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "active" }),
  });
  check("operator can reactivate the subscription", restored.status === 200, `HTTP ${restored.status}`);
  const restoredChat = await customer.request(`/api/widget/${publicKey}/chat`, {
    method: "POST",
    body: JSON.stringify({ message: "One more time", visitorId: "visitor-restored-1" }),
  });
  check("administrator reactivation restores AI access", restoredChat.status === 200, `HTTP ${restoredChat.status}`);

  /* ---------- 7. staff settings and isolation ---------- */
  const beforeStaffPrefs = await customer.request("/api/notifications/preferences");
  const invite = await customer.request("/api/staff/invite", {
    method: "POST",
    body: JSON.stringify({ email: `agent-${stamp}@staff.test`, fullName: "Support Agent", role: "agent" }),
  });
  check("owner can invite a support agent", invite.status === 201, `HTTP ${invite.status} ${invite.body.error || ""}`);
  let inviteToken = invite.body.previewUrl
    ? new URL(invite.body.previewUrl).searchParams.get("token")
    : null;
  if (!inviteToken) {
    for (let i = 0; i < 20 && !inviteToken; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const mail = emailsTo(`agent-${stamp}@staff.test`).find((item) => /invited/i.test(item.subject || ""));
      const match = String(mail?.text || "").match(/token=([a-f0-9]{32,})/i);
      if (match) inviteToken = match[1];
    }
  }
  check("invitation token is delivered", Boolean(inviteToken));

  const staff = session();
  const accepted = await staff.request(`/api/staff/invite/${inviteToken}/accept`, {
    method: "POST",
    body: JSON.stringify({ password: "StaffPass123!", fullName: "Support Agent" }),
  });
  check("agent accepts the invitation", accepted.status === 201 && accepted.body.user?.role === "staff", `HTTP ${accepted.status} ${accepted.body.error || ""}`);

  const staffMe = await staff.request("/api/staff/me");
  check("agent gets their own staff context", staffMe.status === 200 && staffMe.body.role === "staff", `HTTP ${staffMe.status}`);
  check("agent cannot read owner billing", (await staff.request("/api/subscriptions")).status === 403);
  check("agent cannot read owner usage", (await staff.request("/api/usage")).status === 403);
  check("agent cannot read owner support-team settings", (await staff.request("/api/staff")).status === 403);
  check("agent cannot read operator areas", (await staff.request("/api/admin")).status === 404);
  check("agent is refused queue-wide assignment without permission", (await staff.request("/api/staff/assignable")).status === 403);
  check("agent cannot change team roles", (await staff.request(`/api/staff/${invite.body.staff?.id || "00000000-0000-0000-0000-000000000000"}`, {
    method: "PATCH",
    body: JSON.stringify({ role: "manager" }),
  })).status === 403);

  const staffPrefs = await staff.request("/api/notifications/preferences", {
    method: "PATCH",
    body: JSON.stringify({ email: false }),
  });
  check("agent can save their own notification preferences", staffPrefs.status === 200 && staffPrefs.body.preferences?.email === false, `HTTP ${staffPrefs.status}`);
  const ownerPrefsAfter = await customer.request("/api/notifications/preferences");
  check(
    "agent preference changes never touch the owner's preferences",
    ownerPrefsAfter.body.preferences?.email === beforeStaffPrefs.body.preferences?.email,
    `${beforeStaffPrefs.body.preferences?.email} vs ${ownerPrefsAfter.body.preferences?.email}`
  );

  const staffSeesForeignReceipt = await staff.request(`/api/subscriptions/payments/${paymentId}/receipt`);
  check("agent cannot read the owner's receipt", staffSeesForeignReceipt.status === 403 || staffSeesForeignReceipt.status === 404, `HTTP ${staffSeesForeignReceipt.status}`);
} catch (error) {
  console.error("TEST ERROR:", error);
  results.push({ label: "suite completed without an unexpected error", ok: false, detail: error.message });
} finally {
  if (server) server.kill();
  aiServer.close();
  mailServer.close();
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log(`${failed.length} failure(s):`);
  for (const failure of failed) console.log(`  - ${failure.label}${failure.detail ? ` (${failure.detail})` : ""}`);
  process.exit(1);
}
