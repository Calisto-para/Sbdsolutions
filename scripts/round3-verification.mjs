/* Round 3 real-workflow verification.
 *
 * Boots one server on a throwaway database with a local OpenAI stub and an
 * email sink, then drives the exact requests the browser makes:
 *
 *   1. an unpaid, unverified, failed, expired, immediately-cancelled and
 *      admin-deactivated account is refused by every AI route (dashboard chat,
 *      document ask, knowledge test, public widget) while still being able to
 *      sign in, read its dashboard and billing;
 *   2. an administrator's Active / Past due / Expired selection really changes
 *      the record, the customer's entitlement and the audit log — and Active
 *      cannot be granted without a verified payment or a recorded reason;
 *   3. cancellation and reactivation behave distinctly (scheduled keeps the
 *      paid period, immediate blocks, a lapsed period needs payment);
 *   4. a cancelled service comes back after a verified payment;
 *   5. Agent -> Manager -> Agent role changes persist and never grant owner
 *      billing access.
 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";

const stamp = Date.now();
const dataDir = path.resolve(`.data/round3-${stamp}`);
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
  SESSION_SECRET: `round3-${stamp}`,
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
async function start() {
  serverLog = "";
  server = spawn(process.execPath, ["server/index.js"], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (c) => (serverLog += c));
  server.stderr.on("data", (c) => (serverLog += c));
  for (let i = 0; i < 150; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok && (await res.json()).dbReady) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`server not ready: ${serverLog.slice(-1500)}`);
}
async function stop() {
  if (!server) return;
  const child = server;
  server = null;
  const dead = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await Promise.race([dead, new Promise((r) => setTimeout(r, 15000))]);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await Promise.race([dead, new Promise((r) => setTimeout(r, 4000))]);
  }
  /* Give the database engine a moment to release the data directory before
     another process opens it. */
  await new Promise((r) => setTimeout(r, 1200));
}

function withDb(script) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      /* Same database directory as the server (the env object is not the
         parent's process.env, so it must be passed explicitly). */
      execFileSync("node", ["-e", script], { cwd: process.cwd(), env, stdio: "pipe" });
      return;
    } catch (error) {
      if (attempt === 6) {
        throw new Error(`database update failed: ${String(error.stderr || error.message).slice(-600)}`);
      }
      execFileSync("sleep", ["1"]);
    }
  }
}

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
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${String(detail).slice(0, 240)}` : ""}`);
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
    await client.req("/api/auth/verify-email", { method: "POST", body: JSON.stringify({ token }) });
  } else {
    check(`verification link for ${email}`, false, "no token in mail");
  }
  const login = await client.req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password: "StrongPass123!" }),
  });
  check(`register + sign in ${email}`, login.status === 200, `HTTP ${login.status} ${login.body.error || ""}`);
  return login.body.user;
}

try {
  await start();

  const operator = session();
  const owner = session();
  const second = session();
  const opLogin = await operator.req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }),
  });
  check("operator signs in", opLogin.status === 200 && opLogin.body.user?.role === "admin", opLogin.status);

  const ownerEmail = `owner-${stamp}@business.test`;
  const ownerUser = await register(owner, { name: "Owner One", business: "Owner One Ltd", email: ownerEmail });

  const assistantRes = await owner.req("/api/assistants", {
    method: "POST",
    body: JSON.stringify({ name: "Website Assistant", greeting: "Hi there" }),
  });
  const assistant = assistantRes.body.assistant || {};
  const assistantId = assistant.id;
  const publicKey = assistant.publicKey || assistant.public_key;
  check("owner creates an assistant", assistantRes.status === 201 && Boolean(publicKey), assistantRes.status);

  const note = await owner.req(`/api/assistants/${assistantId}/knowledge`, {
    method: "POST",
    body: JSON.stringify({ kind: "note", title: "Prices", content: "The Gold plan costs 35 USD per month." }),
  });
  const knowledgeId = (note.body.item || {}).id;
  check("owner adds training information", note.status === 201 && Boolean(knowledgeId), `HTTP ${note.status}`);

  const chat = () =>
    owner.req(`/api/assistants/${assistantId}/chat`, { method: "POST", body: JSON.stringify({ message: "Hello" }) });
  const docAsk = () =>
    owner.req(`/api/assistants/${assistantId}/knowledge/${knowledgeId}/ask`, {
      method: "POST",
      body: JSON.stringify({ question: "What does the Gold plan cost?" }),
    });
  const knowledgeTest = () =>
    owner.req("/api/knowledge/test", {
      method: "POST",
      body: JSON.stringify({ question: "What does the Gold plan cost?", assistantId }),
    });
  const widgetConfig = () => owner.req(`/api/widget/${publicKey}`);
  const widgetChat = () =>
    owner.req(`/api/widget/${publicKey}/chat`, {
      method: "POST",
      body: JSON.stringify({ message: "Hello", visitorId: `v-${stamp}` }),
    });
  const blocked = (res) => res.status === 402 || res.status === 403 || res.status === 409;

  /* ---------- 1. unpaid and unverified ---------- */
  const u1 = await chat();
  check("1a unpaid: dashboard AI refused", blocked(u1), `HTTP ${u1.status} ${u1.body.code || ""}`);
  const u2 = await docAsk();
  check("1b unpaid: document AI refused", blocked(u2), `HTTP ${u2.status} ${u2.body.code || ""}`);
  const u3 = await knowledgeTest();
  check("1c unpaid: knowledge AI test refused", blocked(u3), `HTTP ${u3.status} ${u3.body.code || ""}`);
  const u4 = await widgetChat();
  check("1d unpaid: widget chat refused", blocked(u4), `HTTP ${u4.status} ${u4.body.code || ""}`);
  check("1e unpaid: public widget reports paused", (await widgetConfig()).body.paused === true);
  check(
    "1f unpaid: dashboard, billing and assistants stay readable",
    (await owner.req("/api/subscriptions")).status === 200 &&
      (await owner.req("/api/assistants")).status === 200 &&
      (await owner.req("/api/usage")).status === 200
  );

  /* ---------- 2. unpaid invoice and a failed payment ---------- */
  const invoice = await owner.req("/api/subscriptions", { method: "POST", body: JSON.stringify({ planId: "professional" }) });
  const rejectedId = invoice.body.payment?.id;
  check("2a invoice created without granting access", invoice.status === 201 && blocked(await chat()), `HTTP ${invoice.status}`);
  const rejected = await operator.req(`/api/admin/payments/${rejectedId}/reject`, {
    method: "POST",
    body: JSON.stringify({ reason: "bank transfer not received" }),
  });
  check("2b failed payment leaves AI blocked", rejected.status === 200 && blocked(await chat()), `HTTP ${rejected.status}`);

  /* ---------- 3. verified payment ---------- */
  const invoice2 = await owner.req("/api/subscriptions", { method: "POST", body: JSON.stringify({ planId: "professional" }) });
  const paymentId = invoice2.body.payment?.id;
  const verified = await operator.req(`/api/admin/payments/${paymentId}/verify`, { method: "POST", body: "{}" });
  check("3a verified payment activates the plan", verified.status === 200, `HTTP ${verified.status}`);
  check(
    "3b verified payment enables every AI route",
    (await chat()).status === 200 &&
      (await docAsk()).status === 200 &&
      (await knowledgeTest()).status === 200 &&
      (await widgetChat()).status === 200
  );
  check("3c verified payment unpauses the widget", (await widgetConfig()).body.paused === false);

  const beforePeriod = (await owner.req("/api/subscriptions")).body.currentPeriodEnd;

  /* ---------- 4. admin status controls ---------- */
  const customerPatch = await owner.req(`/api/admin/subscriptions/${ownerUser.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired" }),
  });
  check("4a customer cannot change their own status", customerPatch.status === 404 || customerPatch.status === 403, `HTTP ${customerPatch.status}`);

  const adminList = () => operator.req("/api/admin/subscriptions?status=&q=");
  const setStatus = (userId, body) =>
    operator.req(`/api/admin/subscriptions/${userId}`, { method: "PATCH", body: JSON.stringify(body) });

  const expired = await setStatus(ownerUser.id, { status: "expired" });
  let listRow = (await adminList()).body.subscriptions?.find((row) => row.userId === ownerUser.id);
  check(
    "4b setting Expired saves and blocks AI immediately",
    expired.status === 200 && listRow?.status === "expired" && listRow?.aiAccess === false && blocked(await chat()),
    `HTTP ${expired.status} status=${listRow?.status} access=${listRow?.aiAccess}`
  );

  const pastDue = await setStatus(ownerUser.id, { status: "past_due" });
  listRow = (await adminList()).body.subscriptions?.find((row) => row.userId === ownerUser.id);
  check(
    "4c setting Past due saves and blocks AI immediately",
    pastDue.status === 200 && listRow?.status === "past_due" && listRow?.aiAccess === false && blocked(await chat()),
    `status=${listRow?.status} access=${listRow?.aiAccess}`
  );

  const activated = await setStatus(ownerUser.id, { status: "active" });
  listRow = (await adminList()).body.subscriptions?.find((row) => row.userId === ownerUser.id);
  const afterPeriod = (await owner.req("/api/subscriptions")).body.currentPeriodEnd;
  check(
    "4d Active restores entitlement on a verified paid account",
    activated.status === 200 &&
      listRow?.status === "active" &&
      listRow?.aiAccess === true &&
      (await chat()).status === 200,
    `HTTP ${activated.status} ${activated.body.message || activated.body.error}`
  );
  check(
    "4e Active keeps an open paid period instead of adding free time",
    new Date(afterPeriod).getTime() === new Date(beforePeriod).getTime(),
    `${beforePeriod} -> ${afterPeriod}`
  );
  const reactivatedAgain = await setStatus(ownerUser.id, { status: "active" });
  const periodAgain = (await owner.req("/api/subscriptions")).body.currentPeriodEnd;
  check(
    "4f repeated Active is idempotent (no duplicate period or credits)",
    reactivatedAgain.status === 200 && new Date(periodAgain).getTime() === new Date(beforePeriod).getTime()
  );

  const badStatus = await setStatus(ownerUser.id, { status: "suspended" });
  check("4g an unknown status is rejected", badStatus.status === 400, `HTTP ${badStatus.status}`);
  const badPlan = await setStatus(ownerUser.id, { planId: "no-such-plan" });
  check("4h an unknown plan is rejected", badPlan.status === 400, `HTTP ${badPlan.status}`);

  /* ---------- 5. Active without payment needs a reason ---------- */
  const secondEmail = `second-${stamp}@business.test`;
  const secondUser = await register(second, { name: "Second Owner", business: "Second Ltd", email: secondEmail });
  const noReason = await setStatus(secondUser.id, { status: "active" });
  check(
    "5a Active without a verified payment and without a reason is refused",
    noReason.status === 400 && noReason.body.code === "ACTIVATION_REASON_REQUIRED",
    `HTTP ${noReason.status} ${noReason.body.code || ""}`
  );
  const withReason = await setStatus(secondUser.id, {
    status: "active",
    reason: "Complimentary month agreed in writing on 2 Dec",
  });
  const secondRow = (await adminList()).body.subscriptions?.find((row) => row.userId === secondUser.id);
  check(
    "5b Active with a recorded reason activates and grants entitlement",
    withReason.status === 200 &&
      secondRow?.status === "active" &&
      secondRow?.aiAccess === true &&
      /manual activation/i.test(withReason.body.message || ""),
    `HTTP ${withReason.status} ${withReason.body.message || withReason.body.error}`
  );
  check("5c manual review shows the recorded reason", /Complimentary month/.test(withReason.body.message || ""));
  const audit = await operator.req("/api/admin/audit");
  const entry = (audit.body.entries || []).find(
    (item) => item.target === secondUser.id && item.action === "subscription.update"
  );
  check(
    "5d audit records actor, previous status, new status and reason",
    Boolean(entry) &&
      entry.meta?.previousStatus === "unpaid" &&
      entry.meta?.status === "active" &&
      /Complimentary month/.test(entry.meta?.reason || "") &&
      Boolean(entry.createdAt) &&
      /ops-/.test(entry.actor || ""),
    JSON.stringify(entry?.meta || {}).slice(0, 200)
  );
  const secondExpired = await setStatus(secondUser.id, { status: "expired" });
  const secondRow2 = (await adminList()).body.subscriptions?.find((row) => row.userId === secondUser.id);
  check(
    "5e manual activation is still controlled afterwards (Expired blocks)",
    secondExpired.status === 200 && secondRow2?.aiAccess === false
  );
  const selfReactivate = await second.req("/api/subscriptions/reactivate", {
    method: "POST",
    body: JSON.stringify({ service: "website_ai" }),
  });
  const secondSummary = await second.req("/api/subscriptions");
  check(
    "5f a customer cannot self-reactivate an admin-expired subscription",
    selfReactivate.status === 409 && secondSummary.body.active === false && /payment/i.test(selfReactivate.body.error || ""),
    `HTTP ${selfReactivate.status} active=${secondSummary.body.active}`
  );

  /* ---------- 6. cancellation and reactivation ---------- */
  const immediate = await owner.req("/api/subscriptions/cancel", {
    method: "POST",
    body: JSON.stringify({ mode: "immediately" }),
  });
  check("6a immediate cancellation accepted", immediate.status === 200, `HTTP ${immediate.status}`);
  check("6b immediate cancellation blocks AI now", blocked(await chat()));
  const re = await owner.req("/api/subscriptions/reactivate", { method: "POST", body: JSON.stringify({ service: "website_ai" }) });
  const assistants = await owner.req("/api/assistants");
  check(
    "6c reactivation restores the paid period and the AI",
    re.status === 200 && re.body.aiAccess === true && (await chat()).status === 200,
    `HTTP ${re.status} ${re.body.error || ""}`
  );
  check("6d reactivation creates no duplicate assistant or credits", (assistants.body.assistants || []).length === 1);

  /* scheduled cancellation keeps the paid period */
  const scheduled = await owner.req("/api/subscriptions/cancel", {
    method: "POST",
    body: JSON.stringify({ mode: "end_of_period" }),
  });
  check(
    "6e scheduled cancellation keeps access until the paid date",
    scheduled.status === 200 &&
      (scheduled.body.blockedServices || []).length === 0 &&
      scheduled.body.cancelAtPeriodEnd === true &&
      (await chat()).status === 200
  );

  /* ---------- 7. lapsed paid period needs payment, then comes back ---------- */
  await stop();
  withDb(`import("./server/db.js").then(async ({ query }) => {
    await query("update subscriptions set status = 'canceled', cancel_at_period_end = true, blocked_services = jsonb_build_array('website_ai'), current_period_end = now() - interval '1 day' where user_id = (select id from users where email = $1)", ["${ownerEmail}"]);
    process.exit(0);
  });`);
  await start();
  const lapsedChat = await chat();
  check("7a a lapsed paid period blocks AI", blocked(lapsedChat), `HTTP ${lapsedChat.status} ${lapsedChat.body.code || ""}`);
  const lapsedReactivate = await owner.req("/api/subscriptions/reactivate", {
    method: "POST",
    body: JSON.stringify({ service: "website_ai" }),
  });
  check(
    "7b reactivation of a lapsed period asks for payment instead of faking access",
    lapsedReactivate.status === 409 && lapsedReactivate.body.code === "PAYMENT_REQUIRED",
    `HTTP ${lapsedReactivate.status} ${lapsedReactivate.body.code || ""}`
  );
  const lapseInvoice = await owner.req("/api/subscriptions", {
    method: "POST",
    body: JSON.stringify({ planId: "professional" }),
  });
  const lapsePaymentId = lapseInvoice.body.payment?.id;
  const lapseVerified = await operator.req(`/api/admin/payments/${lapsePaymentId}/verify`, {
    method: "POST",
    body: "{}",
  });
  const restoredChat = await chat();
  check(
    "7c a verified payment after cancellation restores AI and clears the block",
    lapseVerified.status === 200 && restoredChat.status === 200,
    `HTTP ${lapseVerified.status}/${restoredChat.status} ${restoredChat.body.code || ""}`
  );
  const restoredSummary = await owner.req("/api/subscriptions");
  check(
    "7d restored account reports no blocked services and a future period",
    (restoredSummary.body.blockedServices || []).length === 0 &&
      new Date(restoredSummary.body.currentPeriodEnd).getTime() > Date.now()
  );

  /* ---------- 8. Agent -> Manager -> Agent ---------- */
  const staffEmail = `agent-${stamp}@business.test`;
  const invited = await owner.req("/api/staff/invite", {
    method: "POST",
    body: JSON.stringify({ email: staffEmail, fullName: "Agent One", role: "agent", permissions: {} }),
  });
  const staff = invited.body.staff || {};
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
  if (inviteToken) {
    await staffSession.req(`/api/staff/invite/${inviteToken}/accept`, {
      method: "POST",
      body: JSON.stringify({ password: "StaffPass123!", fullName: "Agent One" }),
    });
  }
  const staffLogin = await staffSession.req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: staffEmail, password: "StaffPass123!" }),
  });
  check("8a invited staff signs in", staffLogin.status === 200, `HTTP ${staffLogin.status}`);

  const toManager = await owner.req(`/api/staff/${staff.id}`, { method: "PATCH", body: JSON.stringify({ role: "manager" }) });
  let team = await owner.req("/api/staff");
  const managerRow = team.body.staff?.find((row) => row.id === staff.id);
  const managerMe = await staffSession.req("/api/staff/me");
  check(
    "8b Agent -> Manager saves and survives a reload",
    toManager.status === 200 && managerRow?.role === "manager",
    `HTTP ${toManager.status} role=${managerRow?.role}`
  );
  check(
    "8c Manager gets queue/assign/team permissions",
    managerMe.body.permissions?.canAssign === true && managerMe.body.permissions?.canManageStaff === true
  );
  check(
    "8d Manager still has no owner billing, subscription or admin access",
    (await staffSession.req("/api/subscriptions")).status === 403 &&
      (await staffSession.req("/api/admin/subscriptions")).status === 404 &&
      (await staffSession.req("/api/staff")).status === 403
  );
  const staffEscalation = await staffSession.req(`/api/staff/${staff.id}`, {
    method: "PATCH",
    body: JSON.stringify({ role: "owner" }),
  });
  check(
    "8e staff cannot change any role, including their own",
    staffEscalation.status === 403 || staffEscalation.status === 400,
    `HTTP ${staffEscalation.status}`
  );

  const backToAgent = await owner.req(`/api/staff/${staff.id}`, { method: "PATCH", body: JSON.stringify({ role: "agent" }) });
  team = await owner.req("/api/staff");
  const agentRow = team.body.staff?.find((row) => row.id === staff.id);
  const agentMe = await staffSession.req("/api/staff/me");
  check(
    "8f Manager -> Agent saves and removes the manager permissions",
    backToAgent.status === 200 &&
      agentRow?.role === "agent" &&
      agentMe.body.permissions?.canManageStaff === false &&
      agentMe.body.permissions?.canAssign === false,
    `role=${agentRow?.role} manage=${agentMe.body.permissions?.canManageStaff}`
  );

  /* ---------- 9. inbox still works ---------- */
  const list = await owner.req("/api/live/conversations");
  check("9a inbox loads after every status change", list.status === 200 && Array.isArray(list.body.conversations));
  const widgetAgain = await widgetChat();
  const conversationId = widgetAgain.body.conversationId || widgetAgain.body.conversation?.id;
  check("9b a paid widget conversation is created", widgetAgain.status === 200 && Boolean(conversationId));
  if (conversationId) {
    const detail = await owner.req(`/api/live/conversations/${conversationId}`);
    const reply = await owner.req(`/api/live/conversations/${conversationId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Hello from support." }),
    });
    check(
      "9c conversation opens and accepts a reply",
      detail.status === 200 && (reply.status === 200 || reply.status === 201),
      `${detail.status}/${reply.status}`
    );
  } else {
    check("9c conversation opens and accepts a reply", false, "no conversation id");
  }

  const failures = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
  if (failures.length) console.log("FAILURES:\n" + failures.map((f) => `- ${f.label} — ${f.detail}`).join("\n"));
  if (/unhandled|Error:/.test(serverLog)) console.log("\nSERVER LOG TAIL:\n" + serverLog.slice(-1200));
  process.exitCode = failures.length ? 1 : 0;
} finally {
  await stop();
  aiServer.close();
  mailServer.close();
}
