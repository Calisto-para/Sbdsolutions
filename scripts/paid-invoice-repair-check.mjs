/* Regression checks for paid invoices whose entitlements never reached the
   paying account — the state an already-affected customer is in:

     - a custom offer the customer accepted and paid for, with the plan and
       credits still on the old plan;
     - a new customer whose invoice is marked paid but whose plan and credits
       never activated.

   Covers the operator's manual path (Admin → Payments → re-apply) and the
   boot-time backfill, and proves neither can grant a second period or a second
   set of credits.

   Run:  node scripts/paid-invoice-repair-check.mjs            (manual repair)
         BOOT_REPAIR=1 node scripts/paid-invoice-repair-check.mjs  (backfill)
*/
const BOOT_REPAIR = process.env.BOOT_REPAIR === "1";

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-paid-repair-${Date.now()}`;
process.env.PORT = process.env.PORT || (BOOT_REPAIR ? "3156" : "3155");
process.env.PORT = process.env.PORT || "3155";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = "paid-repair-secret-0123456789";
process.env.ADMIN_EMAIL = "repair-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Repair Operator";
process.env.ADMIN_EMAILS = "repair-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
process.env.PAYMENT_BANK_NAME = "Test Bank";
process.env.PAYMENT_ACCOUNT_NAME = "SBD Solutions";
process.env.PAYMENT_ACCOUNT_NUMBER = "0123456789";
process.env.PAYMENT_INSTRUCTIONS = "Use your invoice reference.";

const { spawn } = await import("node:child_process");
const fs = (await import("node:fs")).default;

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const stamp = Date.now();
const password = "StrongPass123!";
const customEmail = `repair-custom-${stamp}@example.com`;
const newEmail = `repair-new-${stamp}@example.com`;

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
  /* The manual-repair run must not let the boot backfill do the work for it. */
  if (!BOOT_REPAIR) {
    await query(
      "insert into data_repairs (key, repaired) values ('paid-invoice-entitlements:v1', 0) on conflict (key) do nothing"
    );
  }
  await closeDb();
}

let customPaymentId = "";
let planPaymentId = "";
{
  const bcrypt = (await import("bcryptjs")).default;
  const { query, one, closeDb } = await import("../server/db.js");
  const hash = await bcrypt.hash(password, 10);

  /* Existing customer who paid a custom monthly offer: the payment and the
     offer are both marked paid, but the subscription was never moved. */
  const customUser = await one(
    `insert into users (full_name, business_name, email, phone, country, password_hash, email_verified_at)
     values ('Custom Paid Customer', 'Custom Paid Business', $1, '+2348000000033', 'Nigeria', $2, now())
     returning *`,
    [customEmail, hash]
  );
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end, period_start_at)
     values ($1, 'professional', 'active', true, now() + interval '20 days', now() - interval '10 days')`,
    [customUser.id]
  );
  const request = await one(
    `insert into custom_requests (user_id, kind, product, title, email, requirements, status)
     values ($1, 'subscription', 'Website chatbot', 'Paid but unprovisioned', $2,
             'A bespoke agreement that was paid for but never applied.', 'approved')
     returning *`,
    [customUser.id, customEmail]
  );
  const payment = await one(
    `insert into payments (user_id, plan_id, amount, currency, status, method, description, reference, kind, verified_at)
     values ($1, 'custom', 120, 'USD', 'paid', 'transfer', 'Custom Growth — custom offer', $2, 'custom', now())
     returning *`,
    [customUser.id, `SBD-CR-REPAIR-${stamp}`]
  );
  customPaymentId = payment.id;
  await query(
    `insert into custom_offers (request_id, name, description, price, currency, billing_period, credits,
                                customer_limit, assistant_limit, included_features, status, payment_id, responded_at)
     values ($1, 'Repair Growth', 'Paid monthly agreement', 120, 'USD', 'monthly', 40000, 7, 3,
             'Priority support', 'paid', $2, now())`,
    [request.id, payment.id]
  );

  /* New customer whose payment is marked paid but whose subscription row never
     came into existence (pre-fix verification). */
  const newUser = await one(
    `insert into users (full_name, business_name, email, phone, country, password_hash, email_verified_at)
     values ('Paid New Customer', 'Paid New Business', $1, '+2348000000044', 'Nigeria', $2, now())
     returning *`,
    [newEmail, hash]
  );
  const planPayment = await one(
    `insert into payments (user_id, plan_id, amount, currency, base_amount_usd, base_currency,
                           status, method, description, reference, kind, verified_at)
     values ($1, 'business', 65, 'USD', 65, 'USD', 'paid', 'transfer',
             'Business plan — USD 65.00 per month', $2, 'plan', now())
     returning *`,
    [newUser.id, `SBD-REPAIR-${stamp}`]
  );
  planPaymentId = planPayment.id;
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
  return client;
}

try {
  child = spawn("node", ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
  let ready = false;
  for (let i = 0; i < 90; i += 1) {
    try {
      const data = await (await fetch(`${BASE}/api/health`)).json();
      if (data.dbReady) {
        ready = true;
        break;
      }
    } catch {
      /* starting */
    }
    await sleep(500);
  }
  if (!ready) throw new Error("server did not become ready");

  const admin = session();
  check(
    "admin login",
    (await admin("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
    })).status === 200
  );

  const custom = session();
  check(
    "custom customer login",
    (await custom("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: customEmail, password }),
    })).status === 200
  );
  const newCustomer = session();
  check(
    "new customer login",
    (await newCustomer("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: newEmail, password }),
    })).status === 200
  );

  /* The admin list must tell the operator that this paid invoice still owes the
     customer something. */
  const listPayment = async () => {
    const response = await admin(`/api/admin/payments?q=${encodeURIComponent(customEmail)}`);
    return {
      status: response.status,
      row: (response.body.payments || []).find((entry) => entry.id === customPaymentId),
    };
  };
  let listed = await listPayment();
  check("paid invoice is listed for the operator", Boolean(listed.row), `${listed.status}`);

  if (BOOT_REPAIR) {
    /* The backfill runs in the background once the server is ready. */
    for (let i = 0; i < 40 && listed.row?.entitlementsApplied !== true; i += 1) {
      await sleep(500);
      listed = await listPayment();
    }
    listed = listed.row;
    check("boot backfill already applied the custom offer", listed?.entitlementsApplied === true, `${listed?.entitlementsApplied}`);
    const customSub = await custom("/api/subscriptions");
    check("custom plan is active without an operator click", customSub.body.planId?.startsWith("custom-") && customSub.body.active === true, `${customSub.body.planId} ${customSub.body.status}`);
    check("custom credits are allocated after the backfill", customSub.body.usage?.creditLimit === 40000, `${customSub.body.usage?.creditLimit}`);

    const newSub = await newCustomer("/api/subscriptions");
    check("new customer is on the purchased plan after the backfill", newSub.body.planId === "business" && newSub.body.active === true, `${newSub.body.planId} ${newSub.body.status}`);
    check("new customer got the purchased credits after the backfill", newSub.body.usage?.creditLimit === 25000, `${newSub.body.usage?.creditLimit}`);

    const replay = await admin(`/api/admin/payments/${planPaymentId}/verify`, { method: "POST", body: "{}" });
    check("re-verifying a repaired invoice reports nothing left to do", replay.status === 200 && replay.body.repaired === false, `${replay.status} ${JSON.stringify(replay.body.message || replay.body.error)}`);
    const newAgain = await newCustomer("/api/subscriptions");
    check("re-verify adds no second period", newAgain.body.currentPeriodEnd === newSub.body.currentPeriodEnd, `${newAgain.body.currentPeriodEnd}`);
    check("re-verify adds no second allowance", newAgain.body.usage?.creditLimit === 25000, `${newAgain.body.usage?.creditLimit}`);
  } else {
    check("operator sees that the plan was never applied", listed?.row?.entitlementsApplied === false, `${listed?.row?.entitlementsApplied}`);
    const before = await custom("/api/custom-requests");
    check("unapplied custom offer is not shown on the dashboard yet", before.body.activeOffer == null, JSON.stringify(before.body.activeOffer));

    const customVerify = await admin(`/api/admin/payments/${customPaymentId}/verify`, { method: "POST", body: "{}" });
    check("operator can re-apply the paid custom invoice", customVerify.status === 200 && customVerify.body.repaired === true, `${customVerify.status} ${customVerify.body.error || customVerify.body.message}`);

    const after = await custom("/api/custom-requests");
    check("dashboard now shows the custom plan", after.body.activeOffer?.name === "Repair Growth", JSON.stringify(after.body.activeOffer));
    check("custom plan credits are visible", after.body.activeOffer?.creditsRemaining === 40000, `${after.body.activeOffer?.creditsRemaining}`);
    const customSub = await custom("/api/subscriptions");
    check("account moved onto the custom plan", customSub.body.planId?.startsWith("custom-") && customSub.body.active === true, `${customSub.body.planId} ${customSub.body.status}`);

    const periodEnd = customSub.body.currentPeriodEnd;
    const repeat = await admin(`/api/admin/payments/${customPaymentId}/verify`, { method: "POST", body: "{}" });
    check("re-applying the same invoice reports nothing left to do", repeat.status === 200 && repeat.body.repaired === false, `${repeat.status} ${JSON.stringify(repeat.body.message || repeat.body.error)}`);
    const customAgain = await custom("/api/subscriptions");
    check("re-apply buys no second period", customAgain.body.currentPeriodEnd === periodEnd, `${customAgain.body.currentPeriodEnd}`);
    check("re-apply grants no second set of credits", customAgain.body.usage?.creditLimit === 40000, `${customAgain.body.usage?.creditLimit}`);

    const newVerify = await admin(`/api/admin/payments/${planPaymentId}/verify`, { method: "POST", body: "{}" });
    check("operator can re-apply the paid new-customer invoice", newVerify.status === 200 && newVerify.body.repaired === true, `${newVerify.status} ${newVerify.body.error || newVerify.body.message}`);
    const newSub = await newCustomer("/api/subscriptions");
    check("new customer is on the purchased plan", newSub.body.planId === "business" && newSub.body.active === true, `${newSub.body.planId} ${newSub.body.status}`);
    check("new customer got the purchased credits", newSub.body.usage?.creditLimit === 25000, `${newSub.body.usage?.creditLimit}`);

    /* The customer's own checkout-return path must also accept an invoice the
       provider already marked paid, instead of stopping at "already verified". */
    const selfServe = await custom(`/api/subscriptions/payments/${customPaymentId}/verify`, { method: "POST", body: "{}" });
    check(
      "customer returning to a paid invoice sees the current plan",
      selfServe.status === 200 && Boolean(selfServe.body.planId),
      `${selfServe.status} ${selfServe.body.message || selfServe.body.error}`
    );
  }
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
} finally {
  if (child) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await Promise.race([exited, sleep(4000)]);
  }
}

console.log(failures === 0 ? "\nALL PAID-INVOICE REPAIR CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
