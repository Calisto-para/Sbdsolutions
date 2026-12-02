/* Registration and plan-access checks.

   A brand-new account must have no active paid plan, zero AI agent seats and
   zero staff seats. Agent features unlock only after a plan invoice is verified,
   and then only up to the purchased plan's allowance.

   Run:  node scripts/registration-plan-access-test.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-reg-plan-${Date.now()}`;
process.env.PORT = process.env.PORT || "3134";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "reg-plan-test-secret-0123456789";
process.env.ADMIN_EMAIL = "reg-plan-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Registration Plan Operator";
process.env.ADMIN_EMAILS = "reg-plan-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
/* Bank transfer is a real configured payment method, so the checkout endpoint
   can create a genuine pending invoice without any online provider. */
process.env.PAYMENT_BANK_NAME = "Test Bank";
process.env.PAYMENT_ACCOUNT_NAME = "SBD Solutions";
process.env.PAYMENT_ACCOUNT_NUMBER = "0123456789";
process.env.PAYMENT_INSTRUCTIONS = "Use your invoice reference.";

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
    return { status: response.status, body };
  };
  client.cookie = () => cookie;
  return client;
}

async function startServer() {
  child = spawn("node", ["server/index.js"], { cwd: process.cwd(), env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
  for (let i = 0; i < 80; i += 1) {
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
const tokenFrom = (url) => new URL(String(url || "http://x/?token=")).searchParams.get("token") || "";

try {
  await startServer();

  const owner = session();
  const operator = session();
  const email = `reg-plan-${stamp}@example.com`;

  /* ---------- registration ---------- */
  const registered = await owner("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: "New Account",
      businessName: "New Business",
      email,
      phone: "+2348000000010",
      country: "Nigeria",
      password,
      confirmPassword: password,
    }),
  });
  check("registration succeeds", registered.status === 201, `${registered.status} ${registered.body.error || ""}`);
  const verified = await owner("/api/auth/verify-email", {
    method: "POST",
    body: JSON.stringify({ token: tokenFrom(registered.body.previewUrl) }),
  });
  check("new account verifies and signs in", verified.status === 200, `${verified.status}`);

  const subscription = await owner("/api/subscriptions");
  check("registration is not an active subscription", subscription.body.active === false, `active=${subscription.body.active}`);
  check("registration status is unpaid", subscription.body.status === "unpaid", subscription.body.status);
  check("no agent seats before purchase", subscription.body.usage?.assistantLimit === 0, `assistantLimit=${subscription.body.usage?.assistantLimit}`);
  check("no staff seats before purchase", subscription.body.usage?.staffLimit === 0, `staffLimit=${subscription.body.usage?.staffLimit}`);
  check("agent creation is reported as unavailable", subscription.body.usage?.canCreateAgent === false);

  const overview = await owner("/api/overview");
  check("dashboard overview marks the plan inactive", overview.body.limits?.planActive === false, `${overview.body.limits?.planActive}`);
  check("dashboard overview requests a plan", overview.body.limits?.requiresPlan === true);
  check("dashboard overview shows zero agent seats", overview.body.limits?.limit === 0, `limit=${overview.body.limits?.limit}`);
  check("dashboard overview blocks agent creation", overview.body.limits?.canCreate === false);

  const staff = await owner("/api/staff/me");
  check("owner seat context exists", staff.status === 200, `${staff.status}`);
  check("staff seats are zero before purchase", staff.body.seats?.limit === 0 && staff.body.seats?.canInvite === false, JSON.stringify(staff.body.seats || {}));

  const blockedCreate = await owner("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Should Not Exist" }) });
  check("an unpaid account cannot create an AI agent", blockedCreate.status === 403 && blockedCreate.body.code === "PLAN_LIMIT", `${blockedCreate.status} ${blockedCreate.body.code || ""}`);
  check(
    "the refusal asks for a plan purchase",
    /active plan/i.test(String(blockedCreate.body.error || "")) && /payment/i.test(String(blockedCreate.body.error || "")),
    String(blockedCreate.body.error || "")
  );

  /* ---------- plan purchase ---------- */
  const invoice = await owner("/api/subscriptions", {
    method: "POST",
    body: JSON.stringify({ planId: "professional" }),
  });
  check("choosing a plan opens a pending invoice", invoice.status === 201 && invoice.body.payment?.status === "pending", `${invoice.status} ${invoice.body.error || ""}`);
  const paymentId = invoice.body.payment?.id;

  const stillBlocked = await owner("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Still Blocked" }) });
  check("an invoice alone grants no agent seat", stillBlocked.status === 403, `${stillBlocked.status}`);
  const pendingOverview = await owner("/api/overview");
  check("a pending invoice leaves the plan inactive", pendingOverview.body.limits?.planActive === false);

  await operator("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  const verifiedPayment = await operator(`/api/admin/payments/${paymentId}/verify`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  check("operator verifies the completed payment", verifiedPayment.status === 200, `${verifiedPayment.status} ${verifiedPayment.body.error || ""}`);

  const activated = await owner("/api/subscriptions");
  check("the purchased plan is active", activated.body.active === true && activated.body.status === "active", `${activated.body.status}`);
  check("the purchased plan is Professional", activated.body.planId === "professional", activated.body.planId);
  check("agent seats match the purchased plan", activated.body.usage?.assistantLimit === 3, `assistantLimit=${activated.body.usage?.assistantLimit}`);
  check("staff seats match the purchased plan", activated.body.usage?.staffLimit === 10, `staffLimit=${activated.body.usage?.staffLimit}`);
  check("agent creation is now available", activated.body.usage?.canCreateAgent === true);

  const activatedOverview = await owner("/api/overview");
  check("dashboard overview now shows the active plan", activatedOverview.body.limits?.planActive === true);
  check("dashboard overview shows the purchased allowance", activatedOverview.body.limits?.limit === 3, `limit=${activatedOverview.body.limits?.limit}`);

  const created = [];
  for (const name of ["Agent One", "Agent Two", "Agent Three"]) {
    const result = await owner("/api/assistants", { method: "POST", body: JSON.stringify({ name }) });
    created.push(result);
    check(`paid account creates ${name}`, result.status === 201, `${result.status} ${result.body.error || ""}`);
  }
  const overflow = await owner("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Agent Four" }) });
  check("the purchased allowance is enforced", overflow.status === 403 && overflow.body.code === "PLAN_LIMIT", `${overflow.status} ${overflow.body.code || ""}`);

  const staffAfter = await owner("/api/staff/me");
  check("staff seats unlock with the purchased plan", staffAfter.body.seats?.limit === 10 && staffAfter.body.seats?.canInvite === true, JSON.stringify(staffAfter.body.seats || {}));

  const usage = await owner("/api/assistants");
  check("agent usage reports the purchased limit", usage.body.limits?.limit === 3 && usage.body.limits?.planActive === true, JSON.stringify(usage.body.limits || {}));
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
} finally {
  await stopServer();
}

/* Stored state after the run: the new account is active only because its
   payment was verified, and no other subscription was created along the way. */
try {
  const { query, closeDb } = await import("../server/db.js");
  const rows = await query(
    `select s.status, s.plan_id, s.ai_enabled, s.current_period_end > now() as period_open
       from subscriptions s join users u on u.id = s.user_id
      where lower(u.email) = lower($1)`,
    [`reg-plan-${stamp}@example.com`]
  );
  check("exactly one subscription row exists for the new account", rows.length === 1, `${rows.length} rows`);
  check("the stored subscription is active only after payment", rows[0]?.status === "active" && rows[0]?.plan_id === "professional", JSON.stringify(rows[0]));
  check("the stored subscription period is open", rows[0]?.period_open === true);
  check("AI is enabled after verified payment", rows[0]?.ai_enabled === true);
  await closeDb();
} catch (error) {
  console.log(`FAIL  stored-state check — ${error.message}`);
  failures += 1;
}

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
