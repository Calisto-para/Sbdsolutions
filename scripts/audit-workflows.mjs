/* Real-workflow audit for the subscription, payment, staff and inbox rules.
 *
 * Boots one server on a throwaway database with local OpenAI and email sinks,
 * then drives the same requests the browser makes, in order:
 *   registration -> invoice -> operator verification -> AI access ->
 *   scheduled cancellation -> expiry -> immediate cancellation -> reactivation
 *   -> admin deactivation -> receipt ownership -> staff invite/role/assignment.
 *
 * Every failure printed here is a real behavioural gap, not a unit-level one.
 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";

const stamp = Date.now();
const dataDir = path.resolve(`.data/audit-${stamp}`);
fs.rmSync(dataDir, { recursive: true, force: true });

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

const appPort = await freePort();
const aiPort = await freePort();
const mailPort = await freePort();
const base = `http://127.0.0.1:${appPort}`;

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
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Stub AI reply." } }],
      })
    );
  });
});
await new Promise((r) => aiServer.listen(aiPort, "127.0.0.1", r));

const mailbox = [];
const mailServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    try {
      mailbox.push(JSON.parse(body));
    } catch {
      mailbox.push({ raw: body });
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: `m-${mailbox.length}` }));
  });
});
await new Promise((r) => mailServer.listen(mailPort, "127.0.0.1", r));

const env = {
  ...process.env,
  PGLITE_DIR: dataDir,
  NODE_ENV: "test",
  PORT: String(appPort),
  APP_URL: base,
  SESSION_SECRET: `audit-${stamp}`,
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
const startServer = async () => {
  server = spawn(process.execPath, ["server/index.js"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (c) => (serverLog += c));
  server.stderr.on("data", (c) => (serverLog += c));
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok && (await res.json()).dbReady) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`server not ready: ${serverLog.slice(-1500)}`);
};

function session() {
  let cookie = "";
  return {
    get cookie() {
      return cookie;
    },
    async req(p, options = {}) {
      const res = await fetch(`${base}${p}`, {
        ...options,
        headers: {
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
          ...(options.headers || {}),
        },
      });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0];
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { text };
      }
      return { status: res.status, body, text };
    },
  };
}

const results = [];
const check = (label, ok, detail = "") => {
  results.push({ label, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${String(detail).slice(0, 260)}` : ""}`);
};

async function register(client, { name, business, email }) {
  const res = await client.req("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: name,
      businessName: business,
      email,
      phone: "+2348000000000",
      country: "Nigeria",
      password: "StrongPass123!",
      confirmPassword: "StrongPass123!",
    }),
  });
  let token = res.body.previewUrl ? new URL(res.body.previewUrl).searchParams.get("token") : null;
  for (let i = 0; i < 25 && !token; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    const mail = mailbox.find(
      (m) =>
        (Array.isArray(m.to) ? m.to : [m.to]).some((v) => String(v || "").toLowerCase() === email.toLowerCase()) &&
        /verify/i.test(m.subject || "")
    );
    const match = String(mail?.text || "").match(/token=([a-zA-Z0-9]{16,})/i);
    if (match) token = match[1];
  }
  if (token) {
    const verify = await client.req("/api/auth/verify-email", { method: "POST", body: JSON.stringify({ token }) });
    check(`verify ${email}`, verify.status === 200, `HTTP ${verify.status} ${verify.body.error || ""}`);
  } else {
    check(`verification link for ${email}`, false, "no token in mail");
  }
  const login = await client.req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password: "StrongPass123!" }),
  });
  check(`register+login ${email}`, login.status === 200, `HTTP ${login.status} ${login.body.error || ""}`);
  return login.body.user;
}

try {
  await startServer();

  const operator = session();
  const owner = session();
  const other = session();
  const opLogin = await operator.req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }),
  });
  check("operator signs in", opLogin.status === 200 && opLogin.body.user?.role === "admin", opLogin.status);

  const ownerEmail = `owner-${stamp}@business.test`;
  const ownerUser = await register(owner, { name: "Owner One", business: "Owner One Ltd", email: ownerEmail });
  const otherUser = await register(other, { name: "Other Owner", business: "Other Ltd", email: `other-${stamp}@business.test` });

  /* The support inbox deliberately points at the operator, the old bug target. */
  await owner.req("/api/business", {
    method: "PUT",
    body: JSON.stringify({ name: "Owner One Ltd", supportEmail: env.ADMIN_EMAIL }),
  });

  const assistantRes = await owner.req("/api/assistants", {
    method: "POST",
    body: JSON.stringify({ name: "Website Assistant", greeting: "Hi there" }),
  });
  const assistant = assistantRes.body.assistant || {};
  const assistantId = assistant.id;
  const publicKey = assistant.publicKey || assistant.public_key;
  check("owner creates an assistant", assistantRes.status === 201 && Boolean(publicKey), assistantRes.status);

  const chat = (client = owner) =>
    client.req(`/api/assistants/${assistantId}/chat`, { method: "POST", body: JSON.stringify({ message: "Hello" }) });
  const widget = () => owner.req(`/api/widget/${publicKey}`);
  const widgetChat = () =>
    owner.req(`/api/widget/${publicKey}/chat`, {
      method: "POST",
      body: JSON.stringify({ message: "Hello", visitorId: `v-${stamp}` }),
    });

  /* ---------- A. unpaid ---------- */
  const a1 = await chat();
  check("A1 unpaid: dashboard AI refused", a1.status === 402 || a1.status === 403, `HTTP ${a1.status} ${a1.body.code || ""}`);
  const a2 = await widgetChat();
  check("A2 unpaid: widget chat refused", a2.status === 402 || a2.status === 403, `HTTP ${a2.status} ${a2.body.code || ""}`);
  check("A3 unpaid: public widget paused", (await widget()).body.paused === true, JSON.stringify((await widget()).body.paused));

  /* ---------- B. operator allowance edit must not grant paid AI ---------- */
  const allowance = await operator.req(`/api/admin/users/${ownerUser.id}`, {
    method: "PATCH",
    body: JSON.stringify({ staffAllowance: 3 }),
  });
  check("B0 operator sets a staff allowance", allowance.status === 200, `HTTP ${allowance.status}`);
  const b1 = await chat();
  check(
    "B1 allowance edit must NOT grant AI without payment",
    b1.status === 402 || b1.status === 403,
    `HTTP ${b1.status} ${b1.body.code || "AI answered"}`
  );
  const b2 = await widgetChat();
  check("B2 allowance edit must NOT unpause the widget", b2.status === 402 || b2.status === 403, `HTTP ${b2.status}`);

  /* ---------- C. invoice + verification ---------- */
  const invoice = await owner.req("/api/subscriptions", { method: "POST", body: JSON.stringify({ planId: "professional" }) });
  const paymentId = invoice.body.payment?.id;
  const reference = invoice.body.payment?.reference;
  check("C1 owner creates an invoice", invoice.status === 201 && Boolean(paymentId), `HTTP ${invoice.status} ${invoice.body.error || ""}`);

  mailbox.length = 0;
  const verified = await operator.req(`/api/admin/payments/${paymentId}/verify`, { method: "POST", body: "{}" });
  check("C2 operator verifies the payment", verified.status === 200, `HTTP ${verified.status}`);
  await new Promise((r) => setTimeout(r, 500));

  const customerMail = mailbox.filter(
    (m) =>
      (Array.isArray(m.to) ? m.to : [m.to]).some((v) => String(v || "").toLowerCase() === ownerEmail.toLowerCase()) &&
      /payment confirmed/i.test(m.subject || "")
  );
  check("C3 confirmation email reaches the paying customer", customerMail.length === 1, `${customerMail.length}`);
  check(
    "C4 confirmation is not addressed to the support inbox copy",
    !mailbox.some(
      (m) =>
        (Array.isArray(m.to) ? m.to : [m.to]).some((v) => String(v || "").toLowerCase() === env.ADMIN_EMAIL.toLowerCase()) &&
        /payment confirmed/i.test(m.subject || "")
    ),
    "support inbox"
  );
  const mailText = String(customerMail[0]?.text || "");
  check("C5 email has amount/reference/date/status", /USD 35\.00/.test(mailText) && mailText.includes(reference) && /Payment date: \d{4}/.test(mailText) && /Payment status: Paid/i.test(mailText), mailText.slice(0, 120));

  const c6 = await chat();
  check("C6 paid: dashboard AI works", c6.status === 200 && Boolean(c6.body.reply || c6.body.answer), `HTTP ${c6.status} ${c6.body.error || ""}`);
  const c7 = await widgetChat();
  check("C7 paid: widget chat works", c7.status === 200, `HTTP ${c7.status}`);
  check("C8 paid: widget is not paused", (await widget()).body.paused === false);

  /* repeated verification must not duplicate credits or emails */
  mailbox.length = 0;
  await operator.req(`/api/admin/payments/${paymentId}/verify`, { method: "POST", body: "{}" });
  await new Promise((r) => setTimeout(r, 400));
  check("C9 repeated verify sends no second confirmation", mailbox.filter((m) => /payment confirmed/i.test(m.subject || "")).length === 0);

  /* ---------- D. scheduled cancellation ---------- */
  const cancelScheduled = await owner.req("/api/subscriptions/cancel", {
    method: "POST",
    body: JSON.stringify({ mode: "end_of_period" }),
  });
  check("D1 scheduled cancellation accepted", cancelScheduled.status === 200, `HTTP ${cancelScheduled.status} ${cancelScheduled.body.error || ""}`);
  const d2 = await chat();
  check("D2 scheduled cancellation keeps AI until the paid date", d2.status === 200, `HTTP ${d2.status} ${d2.body.code || ""}`);
  check("D3 scheduled cancellation does not block the service", !(cancelScheduled.body.blockedServices || []).includes("website_ai"));
  check("D4 renewal stopped", cancelScheduled.body.cancelAtPeriodEnd === true);

  /* expiry: the operator marks the period ended, as time would */
  await operator.req(`/api/admin/subscriptions/${ownerUser.id}`, { method: "PATCH", body: JSON.stringify({ status: "expired" }) });
  const d5 = await chat();
  check("D5 expired subscription blocks AI", d5.status === 402 || d5.status === 403, `HTTP ${d5.status} ${d5.body.code || "AI answered"}`);
  const d6 = await widgetChat();
  check("D6 expired subscription blocks the widget", d6.status === 402 || d6.status === 403, `HTTP ${d6.status} ${d6.body.code || "AI answered"}`);
  check("D7 expired subscription pauses public widget", (await widget()).body.paused === true);

  /* ---------- E. immediate cancellation ---------- */
  await operator.req(`/api/admin/subscriptions/${ownerUser.id}`, { method: "PATCH", body: JSON.stringify({ status: "active" }) });
  const e0 = await chat();
  check("E0 admin reactivation restores AI", e0.status === 200, `HTTP ${e0.status}`);
  const immediate = await owner.req("/api/subscriptions/cancel", { method: "POST", body: JSON.stringify({ mode: "immediately" }) });
  check("E1 immediate cancellation accepted", immediate.status === 200, `HTTP ${immediate.status} ${immediate.body.error || ""}`);
  /* The dashboard learns about a cancelled service from the subscription
     summary. It used to be returned only by the cancel response, so a reload
     showed an active-looking page while the AI was already blocked. */
  const summaryAfterImmediate = await owner.req("/api/subscriptions");
  check(
    "E1b subscription summary reports the cancelled service after a reload",
    (summaryAfterImmediate.body.blockedServices || []).includes("website_ai"),
    JSON.stringify(summaryAfterImmediate.body.blockedServices)
  );

  const e2 = await chat();
  check("E2 immediate cancellation blocks AI now", e2.status === 402 || e2.status === 403, `HTTP ${e2.status} ${e2.body.code || "AI answered"}`);
  const e3 = await widgetChat();
  check("E3 immediate cancellation blocks the widget", e3.status === 402 || e3.status === 403, `HTTP ${e3.status}`);

  /* ---------- F. reactivation keeps configuration ---------- */
  const reactivate = await owner.req("/api/subscriptions/reactivate", {
    method: "POST",
    body: JSON.stringify({ service: "website_ai" }),
  });
  check("F1 reactivation accepted", reactivate.status === 200, `HTTP ${reactivate.status} ${reactivate.body.error || ""}`);
  const f2 = await chat();
  check("F2 reactivation restores AI", f2.status === 200, `HTTP ${f2.status} ${f2.body.code || ""}`);
  const assistants = await owner.req("/api/assistants");
  check("F3 reactivation did not duplicate the assistant", (assistants.body.assistants || []).length === 1, (assistants.body.assistants || []).length);

  /* ---------- G. deactivation ---------- */
  await operator.req(`/api/admin/users/${ownerUser.id}`, {
    method: "PATCH",
    body: JSON.stringify({ suspended: true, suspendedReason: "audit" }),
  });
  const g1 = await chat();
  check("G1 suspended account cannot use AI", g1.status === 401 || g1.status === 403, `HTTP ${g1.status}`);
  await operator.req(`/api/admin/users/${ownerUser.id}`, { method: "PATCH", body: JSON.stringify({ suspended: false }) });
  /* Suspension intentionally invalidates live sessions; the customer signs in
     again and must get their access back. */
  const relogin = await owner.req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: ownerEmail, password: "StrongPass123!" }),
  });
  check("G2 unsuspended account can sign in again", relogin.status === 200, `HTTP ${relogin.status} ${relogin.body.error || ""}`);
  const g2 = await chat();
  check("G3 restored account regains AI access", g2.status === 200, `HTTP ${g2.status}`);

  /* ---------- H. receipts ---------- */
  const h1 = await session().req(`/api/subscriptions/payments/${paymentId}/receipt`);
  check("H1 anonymous receipt refused", h1.status === 401, `HTTP ${h1.status}`);
  const h2 = await other.req(`/api/subscriptions/payments/${paymentId}/receipt`);
  check("H2 another customer's receipt hidden", h2.status === 404, `HTTP ${h2.status}`);
  const h3 = await owner.req(`/api/subscriptions/payments/${paymentId}/receipt`);
  check("H3 owner opens their receipt", h3.status === 200 && h3.text.includes(reference), `HTTP ${h3.status}`);

  /* ---------- I. staff ---------- */
  const invited = await owner.req("/api/staff/invite", {
    method: "POST",
    body: JSON.stringify({ email: `agent-${stamp}@business.test`, fullName: "Agent One", role: "agent", permissions: {} }),
  });
  const staff = invited.body.staff || {};
  check("I1 owner invites staff", invited.status === 201 || invited.status === 200, `HTTP ${invited.status} ${invited.body.error || ""}`);

  const team = await owner.req("/api/staff");
  check("I2 Support team loads", team.status === 200 && Array.isArray(team.body.staff), `HTTP ${team.status}`);

  /* Accept the invitation so the seat becomes an active person who can be
     assigned work, then prove the staff side of the workflow. */
  const staffSession = session();
  let inviteToken = invited.body.previewUrl ? invited.body.previewUrl.split("token=")[1] : null;
  for (let i = 0; i < 25 && !inviteToken; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    const match = mailbox
      .map((m) => String(m.text || ""))
      .join("\n")
      .match(/\/accept-invite\?token=([a-zA-Z0-9]{16,})/);
    if (match) inviteToken = match[1];
  }
  const accepted = inviteToken
    ? await staffSession.req(`/api/staff/invite/${inviteToken}/accept`, {
        method: "POST",
        body: JSON.stringify({ password: "StaffPass123!", fullName: "Agent One" }),
      })
    : { status: 0, body: {} };
  check("I2b invited staff accepts the invitation", accepted.status === 201 || accepted.status === 200, `HTTP ${accepted.status}`);
  const staffLogin = await staffSession.req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: `agent-${stamp}@business.test`, password: "StaffPass123!" }),
  });
  check("I2c staff signs in", staffLogin.status === 200, `HTTP ${staffLogin.status}`);
  check(
    "I2d staff cannot read owner billing or the team list",
    (await staffSession.req("/api/subscriptions")).status === 403 && (await staffSession.req("/api/staff")).status === 403
  );
  const escalation = await staffSession.req(`/api/staff/${staff.id}`, {
    method: "PATCH",
    body: JSON.stringify({ role: "manager" }),
  });
  check("I2e staff cannot change roles", escalation.status === 403 || escalation.status === 404, `HTTP ${escalation.status}`);
  const roleChange = await owner.req(`/api/staff/${staff.id}`, { method: "PATCH", body: JSON.stringify({ role: "manager" }) });
  check("I3 role change saved", roleChange.status === 200, `HTTP ${roleChange.status} ${roleChange.body.error || ""}`);
  const teamAfter = await owner.req("/api/staff");
  check(
    "I4 role persists",
    teamAfter.body.staff?.find((s) => s.id === staff.id)?.role === "manager",
    teamAfter.body.staff?.find((s) => s.id === staff.id)?.role
  );

  const assignable = await owner.req("/api/staff/assignable");
  check("I6 assignable list loads for the owner", assignable.status === 200, `HTTP ${assignable.status}`);
  const otherTeam = await other.req("/api/staff");
  check("I7 another business sees only its own team", (otherTeam.body.staff || []).length === 0, (otherTeam.body.staff || []).length);

  /* assignment persistence */
  const widgetConversation = await widgetChat();
  const conversationId = widgetConversation.body.conversationId || widgetConversation.body.conversation?.id;
  if (conversationId) {
    const assigned = await owner.req(`/api/live/conversations/${conversationId}/assign`, {
      method: "POST",
      body: JSON.stringify({ staffId: staff.id }),
    });
    check("I8 owner assigns a conversation", assigned.status === 200, `HTTP ${assigned.status} ${assigned.body.error || ""}`);
    const list = await owner.req("/api/live/conversations");
    const row = (list.body.conversations || []).find((c) => c.id === conversationId);
    check("I9 assignment persists", row?.assignedStaffMemberId === staff.id, row?.assignedStaffMemberId);

    const staffView = await staffSession.req(`/api/live/conversations/${conversationId}`);
    check("I10 assigned staff can open the conversation", staffView.status === 200, `HTTP ${staffView.status}`);
    const staffReply = await staffSession.req(`/api/live/conversations/${conversationId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Hello from support." }),
    });
    check("I11 assigned staff can reply", staffReply.status === 200 || staffReply.status === 201, `HTTP ${staffReply.status}`);
    const staffNotes = await staffSession.req("/api/notifications");
    check(
      "I12 assignment notification reaches only the assigned staff",
      (staffNotes.body.notifications || []).some((n) => /assigned/i.test(n.title || "")),
      (staffNotes.body.notifications || []).map((n) => n.title).slice(0, 3)
    );
    const otherView = await other.req(`/api/live/conversations/${conversationId}`);
    check("I13 another business cannot open the conversation", otherView.status === 404, `HTTP ${otherView.status}`);
  } else {
    check("I8 owner assigns a conversation", false, "no conversation id from widget reply");
  }

  await operator.req(`/api/admin/users/${otherUser.id}`, { method: "PATCH", body: JSON.stringify({ suspended: true }) });

  const failures = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
  if (failures.length) console.log("FAILURES:\n" + failures.map((f) => `- ${f.label} — ${f.detail}`).join("\n"));
  if (/\[db\].*failed|unhandled|Error:/.test(serverLog)) console.log("\nSERVER LOG TAIL:\n" + serverLog.slice(-1200));
  process.exitCode = failures.length ? 1 : 0;
} finally {
  server?.kill();
  aiServer.close();
  mailServer.close();
}
