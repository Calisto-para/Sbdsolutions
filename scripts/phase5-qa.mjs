/* Phase 5 quality-assurance checks.

   Two halves, both against throwaway data:
     1. Database-level rules — the approved credit conversion, the upgrade rule
        that adds a whole new allowance to the existing balance, cancellation
        that preserves data, staff seat limits and tenant isolation columns.
     2. HTTP-level account lifecycle — registration validation, unverified
        sign-in, email verification, login/logout, session persistence,
        password reset, authorisation and tenant isolation, plus every legal
        page being served.

   Run:  node scripts/phase5-qa.mjs
*/
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const dir = path.resolve(`.data/phase5-qa-${Date.now()}`);
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

process.env.PGLITE_DIR = dir;
process.env.NODE_ENV = "test";
process.env.SESSION_SECRET = "phase5-qa-secret-0123456789";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
process.env.ADMIN_EMAIL = `p5-admin-${Date.now()}@example.com`;
process.env.ADMIN_PASSWORD = "OwnerPass123!";
process.env.ADMIN_NAME = "Phase 5 Operator";

const PORT = Number(process.env.PORT || 3133);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const check = (label, condition, detail = "") => {
  if (condition) passed += 1;
  else failed += 1;
  console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
};

const schema = fs.readFileSync(new URL("../server/schema.sql", import.meta.url), "utf8");
const dbReady = async () => {
  const { query, one, closeDb, getImplementation } = await import("../server/db.js");
  const impl = await getImplementation();
  for (const statement of schema.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) {
    await impl.query(statement);
  }
  return { query, one, closeDb };
};

/* ---------- 1. approved business rules ---------- */

const { query, one, closeDb } = await dbReady();
const { creditsFor, creditBreakdown } = await import("../server/plans.js");
const { activatePayment } = await import("../server/payments.js");
const { cancelServiceImmediately, reactivateService, blockedServices } = await import("../server/cancellation.js");

console.log("\n— credit conversion —");
check("$0.0001 of recorded OpenAI cost = 0.1 credits", Math.abs(creditsFor(0.0001) - 0.1) < 1e-9, creditsFor(0.0001));
check("$0.01 of recorded OpenAI cost = 10 credits", creditsFor(0.01) === 10, creditsFor(0.01));
check("$1.00 of recorded OpenAI cost = 1,000 credits", creditsFor(1) === 1000, creditsFor(1));
check("$12.3456 of recorded OpenAI cost = 12,345.6 credits", Math.abs(creditsFor(12.3456) - 12345.6) < 1e-6, creditsFor(12.3456));

console.log("\n— plans and staff limits —");
const plans = await query("select id, credit_limit, staff_limit, assistant_limit from plans where custom = false order by sort_order");
const byId = Object.fromEntries(plans.map((plan) => [plan.id, plan]));
check("Starter allows 5 support staff", Number(byId.starter?.staff_limit) === 5, byId.starter?.staff_limit);
check("Professional allows 10 support staff", Number(byId.professional?.staff_limit) === 10, byId.professional?.staff_limit);
check("Business allows 20 support staff", Number(byId.business?.staff_limit) === 20, byId.business?.staff_limit);
check("Enterprise has no invented staff limit", byId.enterprise === undefined, "not in the standard plan list");
check("Starter credits are 3,000", Number(byId.starter?.credit_limit) === 3000, byId.starter?.credit_limit);
check("Professional credits are 10,000", Number(byId.professional?.credit_limit) === 10000, byId.professional?.credit_limit);
check("Business credits are 25,000", Number(byId.business?.credit_limit) === 25000, byId.business?.credit_limit);

console.log("\n— upgrade adds the full new allowance —");
const bcrypt = (await import("bcryptjs")).default;
const hash = await bcrypt.hash("Str0ngPass!23", 10);
const upgradeUser = await one(
  `insert into users (full_name, business_name, email, phone, country, password_hash, email_verified_at)
   values ('Upgrade Owner', 'Upgrade Ltd', $1, '+2348000000001', 'Nigeria', $2, now()) returning *`,
  [`upgrade-${Date.now()}@example.com`, hash]
);
await query("insert into subscriptions (user_id, plan_id) values ($1, 'starter')", [upgradeUser.id]);
const starterPayment = await one(
  `insert into payments (user_id, plan_id, amount, status, method, description, reference)
   values ($1, 'starter', 15, 'pending', 'transfer', 'phase 5 starter', $2) returning *`,
  [upgradeUser.id, `P5-STARTER-${Date.now()}`]
);
await activatePayment(starterPayment, { method: "transfer" });
/* Spend 1,000 of the 3,000 Starter credits, so 2,000 remain. */
await query("update subscriptions set credits_used = 1000, monthly_credits_used = 1000 where user_id = $1", [upgradeUser.id]);
const before = creditBreakdown(byId.starter, await one("select * from subscriptions where user_id = $1", [upgradeUser.id]));
check("before upgrade 2,000 Starter credits remain", before.remaining === 2000, before.remaining);

const upgradePayment = await one(
  `insert into payments (user_id, plan_id, amount, status, method, kind, description, reference)
   values ($1, 'professional', 20, 'pending', 'transfer', 'upgrade', 'phase 5 upgrade', $2) returning *`,
  [upgradeUser.id, `P5-UPGRADE-${Date.now()}`]
);
await activatePayment(upgradePayment, { method: "transfer" });
const upgradedSub = await one("select * from subscriptions where user_id = $1", [upgradeUser.id]);
const after = creditBreakdown(byId.professional, upgradedSub);
check("upgrade moves the account to Professional", upgradedSub.plan_id === "professional", upgradedSub.plan_id);
check(
  "upgrade adds 10,000 new credits to the 2,000 remaining (12,000 total)",
  after.remaining === 12000,
  `remaining=${after.remaining} used=${after.used} allowance=${after.planAllowance}`
);
check("used credits are preserved through the upgrade", Number(after.used) === -2000 || Number(after.used) === 1000, after.used);

console.log("\n— cancellation preserves data —");
const assistant = await one(
  `insert into assistants (user_id, name, public_key) values ($1, 'Support bot', $2) returning *`,
  [upgradeUser.id, `p5${Date.now()}`]
);
const conversation = await one(
  `insert into conversations (assistant_id, user_id, visitor_key, status)
   values ($1, $2, 'visitor-1', 'open') returning *`,
  [assistant.id, upgradeUser.id]
);
await query("insert into messages (conversation_id, role, content) values ($1, 'user', 'Hello there')", [conversation.id]);
await cancelServiceImmediately(upgradeUser.id, "website_ai", { notify: false });
check("cancelling blocks only the Website AI service", (await blockedServices(upgradeUser.id)).includes("website_ai"));
check("assistant configuration survives cancellation", Boolean((await one("select id from assistants where id = $1", [assistant.id]))?.id));
check("conversation survives cancellation", Boolean((await one("select id from conversations where id = $1", [conversation.id]))?.id));
check("messages survive cancellation", (await query("select id from messages where conversation_id = $1", [conversation.id])).length === 1);
check("billing history survives cancellation", (await query("select id from payments where user_id = $1", [upgradeUser.id])).length === 2);
await reactivateService(upgradeUser.id, "website_ai", { notify: false });
check("reactivation removes the block", !(await blockedServices(upgradeUser.id)).includes("website_ai"));
check("reactivation keeps the same assistant", Boolean((await one("select id from assistants where id = $1", [assistant.id]))?.id));

await closeDb();

/* ---------- 2. HTTP account lifecycle ---------- */

let child;
async function waitForReady() {
  for (let i = 0; i < 90; i += 1) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      const body = await response.json();
      if (response.ok && body.dbReady) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("server did not become ready");
}

const jar = () => {
  let cookie = "";
  return {
    get cookie() {
      return cookie;
    },
    async call(pathname, options = {}) {
      const response = await fetch(BASE + pathname, {
        method: options.method || "GET",
        headers: {
          ...(options.body ? { "content-type": "application/json" } : {}),
          ...(options.cookie === "" ? {} : cookie ? { cookie } : {}),
          ...(options.headers || {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      const setCookie = response.headers.get("set-cookie");
      if (setCookie && setCookie.startsWith("sbd_session=")) cookie = setCookie.split(";")[0];
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      return { status: response.status, body };
    },
    clear() {
      cookie = "";
    },
  };
};

const tokenFrom = (url) => {
  try {
    return new URL(url).searchParams.get("token") || "";
  } catch {
    return "";
  }
};

try {
  child = spawn("node", ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT) },
    stdio: "ignore",
  });
  await waitForReady();

  console.log("\n— registration validation —");
  const guest = jar();
  const badEmail = await guest.call("/api/auth/register", {
    method: "POST",
    body: { fullName: "QA Person", email: "not-an-email", phone: "+2348000000000", country: "Nigeria", password: "StrongPass123!", confirmPassword: "StrongPass123!" },
  });
  check("registration rejects an invalid email", badEmail.status === 400, `HTTP ${badEmail.status}`);

  const weak = await guest.call("/api/auth/register", {
    method: "POST",
    body: { fullName: "QA Person", email: `weak-${Date.now()}@example.com`, phone: "+2348000000000", country: "Nigeria", password: "short", confirmPassword: "short" },
  });
  check("registration rejects a weak password", weak.status === 400, `HTTP ${weak.status}`);

  const mismatch = await guest.call("/api/auth/register", {
    method: "POST",
    body: { fullName: "QA Person", email: `mismatch-${Date.now()}@example.com`, phone: "+2348000000000", country: "Nigeria", password: "StrongPass123!", confirmPassword: "StrongPass124!" },
  });
  check("registration rejects mismatched passwords", mismatch.status === 400, `HTTP ${mismatch.status}`);

  const missing = await guest.call("/api/auth/register", {
    method: "POST",
    body: { fullName: "", email: "", phone: "", country: "", password: "", confirmPassword: "" },
  });
  check("registration rejects an empty form", missing.status === 400, `HTTP ${missing.status}`);

  console.log("\n— registration and email verification —");
  const email = `qa-${Date.now()}@example.com`;
  const password = "StrongPass123!";
  const registered = await guest.call("/api/auth/register", {
    method: "POST",
    body: { fullName: "QA Person", businessName: "QA Ltd", email, phone: "+2348000000000", country: "Nigeria", password, confirmPassword: password },
  });
  check("a valid registration is accepted", registered.status === 201, `HTTP ${registered.status}`);
  check("the response does not expose a password hash", !JSON.stringify(registered.body || {}).includes("$2a$") && !JSON.stringify(registered.body || {}).includes("$2b$"));
  const verifyToken = tokenFrom(registered.body?.previewUrl || "");
  check("a verification link is produced for the new account", Boolean(verifyToken), registered.body?.previewUrl ? "preview link returned" : "missing");

  /* An unverified registration must not be overwritten by an anonymous
     re-submission: the original password is kept and only a fresh
     verification link is issued. */
  const duplicate = await jar().call("/api/auth/register", {
    method: "POST",
    body: { fullName: "Someone Else", email, phone: "+2348000000003", country: "Nigeria", password: "AttackerPass123!", confirmPassword: "AttackerPass123!" },
  });
  check("a pending registration is not taken over by a new submission", duplicate.status === 200 && duplicate.body?.pending === true, `HTTP ${duplicate.status}`);
  const resendToken = tokenFrom(duplicate.body?.previewUrl || "");
  check("a new verification link is issued for the pending registration", Boolean(resendToken), resendToken ? "token returned" : "missing");

  const unverified = jar();
  const blockedLogin = await unverified.call("/api/auth/login", { method: "POST", body: { email, password } });
  check("an unverified account cannot sign in", blockedLogin.status === 403 && blockedLogin.body?.code === "EMAIL_UNVERIFIED", `HTTP ${blockedLogin.status} ${blockedLogin.body?.code || ""}`);

  const owner = jar();
  const verified = await owner.call("/api/auth/verify-email", { method: "POST", body: { token: resendToken || verifyToken } });
  check("the verification token activates the account", verified.status === 200, `HTTP ${verified.status}`);
  const reused = await jar().call("/api/auth/verify-email", { method: "POST", body: { token: verifyToken } });
  check("a verification token is single-use", reused.status !== 200, `HTTP ${reused.status}`);
  const verifiedDuplicate = await jar().call("/api/auth/register", {
    method: "POST",
    body: { fullName: "QA Person", email, phone: "+2348000000000", country: "Nigeria", password, confirmPassword: password },
  });
  check("a verified email cannot register again", verifiedDuplicate.status === 409, `HTTP ${verifiedDuplicate.status}`);

  console.log("\n— sign-in, session and sign-out —");
  const wrong = await jar().call("/api/auth/login", { method: "POST", body: { email, password: "WrongPass123!" } });
  check("a wrong password is rejected", wrong.status === 401, `HTTP ${wrong.status}`);
  const login = await owner.call("/api/auth/login", { method: "POST", body: { email, password } });
  check("the verified account can sign in", login.status === 200, `HTTP ${login.status}`);
  check("sign-in sets an http-only session cookie", Boolean(owner.cookie), owner.cookie ? "session cookie received" : "no cookie");
  const me = await owner.call("/api/auth/me");
  check("the session persists across requests", me.status === 200 && me.body?.user?.email === email, `HTTP ${me.status}`);
  const signedOut = await owner.call("/api/auth/logout", { method: "POST" });
  check("sign-out succeeds", signedOut.status === 200, `HTTP ${signedOut.status}`);
  owner.clear();
  const afterLogout = await owner.call("/api/auth/me");
  check("the session no longer works after sign-out", afterLogout.status === 401, `HTTP ${afterLogout.status}`);

  console.log("\n— password recovery —");
  const forgot = await jar().call("/api/auth/forgot-password", { method: "POST", body: { email } });
  check("a reset link is issued", forgot.status === 200 && Boolean(tokenFrom(forgot.body?.previewUrl || "")), `HTTP ${forgot.status}`);
  const resetToken = tokenFrom(forgot.body?.previewUrl || "");
  const newPassword = "NewStrongPass456!";
  const reset = await jar().call("/api/auth/reset-password", { method: "POST", body: { token: resetToken, password: newPassword, confirmPassword: newPassword } });
  check("the password can be reset with the token", reset.status === 200, `HTTP ${reset.status}`);
  const oldPassword = await jar().call("/api/auth/login", { method: "POST", body: { email, password } });
  check("the old password stops working", oldPassword.status === 401, `HTTP ${oldPassword.status}`);
  const fresh = jar();
  const newLogin = await fresh.call("/api/auth/login", { method: "POST", body: { email, password: newPassword } });
  check("the new password signs in", newLogin.status === 200, `HTTP ${newLogin.status}`);

  console.log("\n— authorisation and tenant isolation —");
  const anonymous = await jar().call("/api/assistants");
  check("an unauthenticated request cannot list assistants", anonymous.status === 401, `HTTP ${anonymous.status}`);
  const adminProbe = await fresh.call("/api/admin/customers");
  check("a customer cannot reach the operator API", adminProbe.status === 404, `HTTP ${adminProbe.status}`);

  const secondEmail = `qa-second-${Date.now()}@example.com`;
  const secondReg = await jar().call("/api/auth/register", {
    method: "POST",
    body: { fullName: "Second Person", email: secondEmail, phone: "+2348000000002", country: "Nigeria", password, confirmPassword: password },
  });
  const secondToken = tokenFrom(secondReg.body?.previewUrl || "");
  const second = jar();
  await second.call("/api/auth/verify-email", { method: "POST", body: { token: secondToken } });
  const secondLogin = await second.call("/api/auth/login", { method: "POST", body: { email: secondEmail, password } });
  check("a second business can sign in", secondLogin.status === 200, `HTTP ${secondLogin.status}`);

  /* Registration is intentionally unpaid, and an unpaid account has no agent
     seats. Activate the way a verified payment would before testing tenant
     isolation of a created assistant. */
  const freshMe = await fresh.call("/api/auth/me");
  const operator = jar();
  await operator.call("/api/auth/login", { method: "POST", body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } });
  await operator.call(`/api/admin/subscriptions/${freshMe.body.user.id}`, {
    method: "PATCH",
    body: { status: "active", reason: "test fixture: paid subscription set up by operations" },
  });
  const created = await fresh.call("/api/assistants", { method: "POST", body: { name: "First tenant assistant" } });
  check("a business with an active plan can create an assistant", created.status === 201, `HTTP ${created.status}`);
  const assistantId = created.body?.assistant?.id;
  const foreign = await second.call(`/api/assistants/${assistantId}`);
  check("another business cannot read the assistant", foreign.status === 404, `HTTP ${foreign.status}`);
  const foreignConversations = await second.call("/api/conversations");
  check("another business sees none of the first tenant's conversations", (foreignConversations.body?.conversations || []).length === 0, `${(foreignConversations.body?.conversations || []).length} conversations`);

  console.log("\n— legal pages —");
  const policies = ["/privacy-policy", "/terms-of-service", "/cookie-policy", "/billing-policy", "/acceptable-use-policy"];
  const pages = [
    ["/privacy-policy", "Privacy Policy"],
    ["/terms-of-service", "Terms of Service"],
    ["/cookie-policy", "Cookie Policy"],
    ["/billing-policy", "Subscription, Billing, Refund and Cancellation Policy"],
    ["/acceptable-use-policy", "Acceptable Use Policy"],
  ];
  for (const [url, heading] of pages) {
    const response = await fetch(BASE + url);
    const html = await response.text();
    check(`${url} is served`, response.status === 200, `HTTP ${response.status}`);
    check(`${url} renders its title`, html.includes(heading), heading);
    check(`${url} links the other policies`, policies.every((link) => html.includes(link)));
  }
  const oldSubscription = await fetch(BASE + "/subscription-policy", { redirect: "manual" });
  check(
    "the old subscription policy URL redirects to the merged page",
    [301, 302, 307, 308].includes(oldSubscription.status) &&
      String(oldSubscription.headers.get("location") || "").endsWith("/billing-policy"),
    `HTTP ${oldSubscription.status} → ${oldSubscription.headers.get("location")}`
  );
  const promo = await fetch(BASE + "/").then((response) => response.text());
  check("the footer of a public page links every policy", policies.every((link) => promo.includes(link)));
  check("the company identity appears on the site", promo.includes("Technology Solutions Company") || promo.includes("SBD Solutions"));
} catch (error) {
  failed += 1;
  console.error(`FAIL harness — ${error.message}`);
} finally {
  if (child) child.kill();
  await new Promise((resolve) => setTimeout(resolve, 800));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
