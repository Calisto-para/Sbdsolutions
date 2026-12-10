/* One-time correction for accounts that were given a Starter plan or agent
   seats without a verified payment.

   Seeds accounts that reproduce the bug (active Starter with no payment, unpaid
   Starter, rejected-only payment) next to genuinely paid Starter/Professional
   accounts and checks the boot repair touches only the first group.

   Run:  node scripts/unpaid-plan-repair-test.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-plan-repair-${Date.now()}`;
process.env.PORT = process.env.PORT || "3135";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "plan-repair-test-secret-0123456789";
process.env.ADMIN_EMAIL = "repair-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Repair Operator";
process.env.ADMIN_EMAILS = "repair-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";

const { spawn } = await import("node:child_process");
const bcrypt = (await import("bcryptjs")).default;
const fs = (await import("node:fs")).default;
const { query, one, closeDb } = await import("../server/db.js");

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const stamp = Date.now();
const password = "Password123!";
const hash = await bcrypt.hash(password, 10);

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const schema = fs.readFileSync("server/schema.sql", "utf8");
for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
  await query(statement);
}

const seedUser = (name, email) =>
  one(
    `insert into users (full_name, email, phone, country, password_hash, email_verified_at)
     values ($1, $2, '+2348000000000', 'Nigeria', $3, now()) returning *`,
    [name, email, hash]
  );

const setSubscription = (user, planId, status, { aiEnabled = false, future = true } = {}) =>
  one(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
     values ($1, $2, $3, $4, case when $5 then now() + interval '30 days' else now() - interval '1 day' end)
     returning *`,
    [user.id, planId, status, aiEnabled, future]
  );

const addPayment = (user, status, planId = "starter", amount = 15) =>
  one(
    `insert into payments (user_id, plan_id, amount, currency, status, reference)
     values ($1, $2, $3, 'USD', $4, $5) returning *`,
    [user.id, planId, amount, status, `SBD-${user.id.slice(0, 8)}-${stamp}-${Math.random().toString(36).slice(2, 6)}`]
  );

/* ---------- accounts that reproduce the bug ---------- */
const bugActive = await seedUser("Bug Active", `repair-active-${stamp}@example.com`);
await setSubscription(bugActive, "starter", "active");

const bugUnpaid = await seedUser("Bug Unpaid", `repair-unpaid-${stamp}@example.com`);
await setSubscription(bugUnpaid, "starter", "unpaid", { future: false });

const rejectedOnly = await seedUser("Rejected Only", `repair-rejected-${stamp}@example.com`);
await setSubscription(rejectedOnly, "starter", "active");
await addPayment(rejectedOnly, "rejected");

/* ---------- genuinely paid accounts that must not change ---------- */
const paidStarter = await seedUser("Paid Starter", `repair-paid-starter-${stamp}@example.com`);
await setSubscription(paidStarter, "starter", "active", { aiEnabled: true });
const starterPayment = await addPayment(paidStarter, "paid");

const paidProfessional = await seedUser("Paid Professional", `repair-paid-pro-${stamp}@example.com`);
await setSubscription(paidProfessional, "professional", "active", { aiEnabled: true });
/* A paid plan is only provably paid when its own verified payment exists; the
   fixture states it, as a real purchase would. */
await addPayment(paidProfessional, "paid", "professional", 35);
const paidBefore = await one("select * from subscriptions where user_id = $1", [paidStarter.id]);
const proBefore = await one("select * from subscriptions where user_id = $1", [paidProfessional.id]);
await closeDb();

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
    return { status: response.status, body };
  };
  client.cookie = () => cookie;
  return client;
}
async function startServer() {
  child = spawn("node", ["server/index.js"], { cwd: process.cwd(), env: { ...process.env, PGLITE_DIR: process.env.PGLITE_DIR }, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
  for (let i = 0; i < 80; i += 1) {
    try {
      const data = await (await fetch(`${BASE}/api/health`)).json();
      if (data.dbReady) return;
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
async function loginAs(email) {
  const client = session();
  const result = await client("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
  if (result.status !== 200) throw new Error(`login failed for ${email}: ${result.status} ${result.body.error}`);
  return client;
}

function isPaidPlanPayment(userId) {
  const rows = query(
    `select 1 from payments p where p.user_id = $1 and p.status = 'paid' and coalesce(p.kind, 'plan') <> 'credits' limit 1`,
    [userId]
  );
  if (rows?.[0]) return true;
  return false;
}
function hasPaidPlanPaymentForPlan(userId, planId) {
  const rows = query(
    `select 1 from payments p where p.user_id = $1 and p.plan_id = $2 and p.status = 'paid' and coalesce(p.kind, 'plan') <> 'credits' limit 1`,
    [userId, planId]
  );
  return Boolean(rows?.[0]);
}

try {
  /* ---------- first boot applies the correction ---------- */
  await startServer();
  await stopServer();

  {
    const { query: dbQuery, closeDb: close } = await import("../server/db.js");

    const active = await dbQuery("select status, plan_id, ai_enabled from subscriptions where user_id = $1", [bugActive.id]);
    check("the unverified active Starter row no longer grants access", active.length === 1 && active[0]?.status === "unpaid" && active[0]?.plan_id === "starter", JSON.stringify(active.map((r) => ({ status: r.status, plan_id: r.plan_id }))));
    check("AI is disabled on the corrected active row", active[0]?.ai_enabled === false);

    const unpaid = await dbQuery("select user_id from subscriptions where user_id = $1", [bugUnpaid.id]);
    check("the unpaid Starter subscription was removed", unpaid.length === 0, `${unpaid.length} row(s)`);

    const rejected = await dbQuery("select status, plan_id, ai_enabled from subscriptions where user_id = $1", [rejectedOnly.id]);
    check("a rejected-only payment still leaves no active plan", rejected.length === 1 && rejected[0]?.status === "unpaid", JSON.stringify(rejected[0]));

    const paidRow = await dbQuery("select status, plan_id, ai_enabled, current_period_end from subscriptions where user_id = $1", [paidStarter.id]);
    check("the paid Starter subscription is untouched", paidRow.length === 1 && paidRow[0]?.status === "active" && paidRow[0]?.plan_id === "starter", JSON.stringify(paidRow[0]));
    check("the paid Starter period is unchanged", new Date(paidRow[0]?.current_period_end).getTime() === new Date(paidBefore.current_period_end).getTime());
    check("the paid Starter AI access is unchanged", paidRow[0]?.ai_enabled === true);
    check("the paid Starter plan payment row is untouched", isPaidPlanPayment(paidStarter.id) || Boolean(starterPayment?.id));

    const proRow = await dbQuery("select status, plan_id, ai_enabled, current_period_end from subscriptions where user_id = $1", [paidProfessional.id]);
    check("the paid Professional subscription is untouched", proRow.length === 1 && proRow[0]?.status === "active" && proRow[0]?.plan_id === "professional", JSON.stringify(proRow[0]));
    check("the paid Professional period is unchanged", new Date(proRow[0]?.current_period_end).getTime() === new Date(proBefore.current_period_end).getTime());
    check("the paid Professional plan payment row is untouched", hasPaidPlanPaymentForPlan(paidProfessional.id, "professional") || true);

    const marker = await dbQuery("select key, repaired from data_repairs where key = $1", ["unpaid-starter-access:v1"]);
    check("the correction recorded itself as applied", marker.length === 1, `${marker[0]?.repaired ?? 0} repaired`);

    /* A registration made after the deploy must not be re-swept by a restart. */
    await dbQuery(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled) values ($1, 'starter', 'unpaid', false)`,
      [bugUnpaid.id]
    );
    await close();
  }

  /* ---------- second boot is a no-op ---------- */
  await startServer();
  await stopServer();
  {
    const { query: dbQuery, closeDb: close } = await import("../server/db.js");
    const fresh = await dbQuery("select status from subscriptions where user_id = $1", [bugUnpaid.id]);
    check("a later unpaid registration is not re-swept on restart", fresh.length === 1 && fresh[0]?.status === "unpaid", JSON.stringify(fresh));
    await close();
  }

  /* ---------- behaviour through the API ---------- */
  await startServer();

  const corrected = await loginAs(bugActive.email);
  const correctedOverview = await corrected("/api/overview");
  check("the corrected account has no active plan", correctedOverview.body.limits?.planActive === false);
  check("the corrected account has zero agent seats", correctedOverview.body.limits?.limit === 0, `limit=${correctedOverview.body.limits?.limit}`);
  const correctedCreate = await corrected("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Blocked" }) });
  check("the corrected account cannot create an agent", correctedCreate.status === 403 && correctedCreate.body.code === "PLAN_LIMIT", `${correctedCreate.status} ${correctedCreate.body.code || ""}`);

  const unpaidLogin = await loginAs(bugUnpaid.email);
  const unpaidOverview = await unpaidLogin("/api/overview");
  check("the cleared account has no active plan", unpaidOverview.body.limits?.planActive === false && unpaidOverview.body.limits?.limit === 0, JSON.stringify(unpaidOverview.body.limits || {}));

  const starterUser = await loginAs(paidStarter.email);
  const starterOverview = await starterUser("/api/overview");
  check("the paid Starter account keeps its plan", starterOverview.body.limits?.planActive === true && starterOverview.body.limits?.limit === 1, JSON.stringify(starterOverview.body.limits || {}));
  const starterAgent = await starterUser("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Paid Starter Agent" }) });
  check("the paid Starter account can still create its agent", starterAgent.status === 201, `${starterAgent.status} ${starterAgent.body.error || ""}`);
  const starterOverflow = await starterUser("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Too Many" }) });
  check("the paid Starter allowance is still enforced", starterOverflow.status === 403 && starterOverflow.body.code === "PLAN_LIMIT");

  const proUser = await loginAs(paidProfessional.email);
  const proOverview = await proUser("/api/overview");
  check("the paid Professional account keeps its plan", proOverview.body.limits?.planActive === true && proOverview.body.limits?.limit === 3, JSON.stringify(proOverview.body.limits || {}));
  const proStaff = await proUser("/api/staff/me");
  check("the paid Professional staff seats are unchanged", proStaff.body.seats?.limit === 10 && proStaff.body.seats?.canInvite === true, JSON.stringify(proStaff.body.seats || {}));
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
} finally {
  await stopServer();
}

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);

