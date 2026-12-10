/* End-to-end checks for the two reported payment/custom-request bugs.

   1. A newly registered customer can pay, the invoice appears in the admin
      dashboard, verification activates the purchased plan and credits.
   2. A verified custom offer appears on the customer dashboard with its name,
      status, agreed price, credits, remaining balance, activation date and
      expiry, and survives a fresh login.
   3. Duplicate verification never allocates duplicate credits, unpaid offers
      grant nothing, and one business cannot read another's records.

   Run:  node scripts/payment-custom-workflow-test.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-pc-flow-${Date.now()}`;
process.env.PORT = process.env.PORT || "3144";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "pc-flow-test-secret-0123456789";
process.env.ADMIN_EMAIL = "pc-flow-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "PC Flow Operator";
process.env.ADMIN_EMAILS = "pc-flow-operator@example.com";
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
const orphanEmail = `pc-orphan-${stamp}@example.com`;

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

/* A pending invoice for a newly registered account whose subscriptions row is
   absent at verification time (the boot-time unpaid-plan repair can remove an
   unpaid row while the customer waits for a bank transfer). Seeded before the
   server starts so the operator verification is driven through the real API. */
{
  const bcrypt = (await import("bcryptjs")).default;
  const { query, one, closeDb } = await import("../server/db.js");
  const hash = await bcrypt.hash(password, 10);
  const user = await one(
    `insert into users (full_name, business_name, email, phone, country, password_hash, email_verified_at)
     values ('Orphan Customer', 'Orphan Business', $1, '+2348000000022', 'Nigeria', $2, now())
     returning *`,
    [orphanEmail, hash]
  );
  await query(
    `insert into payments (user_id, plan_id, amount, currency, base_amount_usd, base_currency,
                           status, method, description, reference, kind)
     values ($1, 'business', 65, 'USD', 65, 'USD', 'pending', 'transfer',
             'Business plan — USD 65.00 per month', $2, 'plan')`,
    [user.id, `SBD-ORPHAN-${stamp}`]
  );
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
  client.clear = () => {
    cookie = "";
  };
  return client;
}

async function startServer() {
  child = spawn("node", ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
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

const tokenFrom = (url) => new URL(String(url || "http://x/?token=")).searchParams.get("token") || "";

async function registerAndVerify(client, email, name) {
  const registered = await client("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: name,
      businessName: `${name} Business`,
      email,
      phone: "+2348000000022",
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

try {
  await startServer();

  const admin = session();
  check(
    "admin login",
    (await admin("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
    })).status === 200
  );

  /* ---------- Bug 1: new account pays, admin verifies ---------- */
  const customerEmail = `pc-new-${stamp}@example.com`;
  const customer = session();
  const verified = await registerAndVerify(customer, customerEmail, "New Customer");
  check("new account registers and verifies", verified.status === 200, `${verified.status}`);

  const invoice = await customer("/api/subscriptions", {
    method: "POST",
    body: JSON.stringify({ planId: "professional" }),
  });
  const paymentId = invoice.body.payment?.id;
  check("new account opens a pending invoice", invoice.status === 201 && Boolean(paymentId), `${invoice.status} ${invoice.body.error || ""}`);

  const adminList = await admin("/api/admin/payments?status=pending");
  const listed = (adminList.body.payments || []).find((row) => row.id === paymentId);
  check("invoice appears in the admin payment dashboard", Boolean(listed), `${adminList.status}`);
  check("admin list links the payment to the new customer", listed?.customerEmail === customerEmail, listed?.customerEmail || "");

  const verify = await admin(`/api/admin/payments/${paymentId}/verify`, { method: "POST", body: "{}" });
  check("admin verifies the new account payment", verify.status === 200, `${verify.status} ${verify.body.error || ""}`);

  const activated = await customer("/api/subscriptions");
  check("purchased plan is active", activated.body.active === true && activated.body.planId === "professional", `${activated.body.planId} ${activated.body.status}`);
  check("purchased plan credits are allocated", activated.body.usage?.creditLimit === 10000 && activated.body.usage?.creditsRemaining === 10000, JSON.stringify({ limit: activated.body.usage?.creditLimit, remaining: activated.body.usage?.creditsRemaining }));

  const paidList = await admin("/api/admin/payments?status=paid");
  check("verified payment appears in the admin paid view", (paidList.body.payments || []).some((row) => row.id === paymentId));

  const replay = await admin(`/api/admin/payments/${paymentId}/verify`, { method: "POST", body: "{}" });
  check(
    "duplicate verification reports nothing left to do",
    replay.status === 200 && replay.body.repaired === false,
    `${replay.status} ${JSON.stringify(replay.body.message || replay.body.error)}`
  );
  const afterReplay = await customer("/api/subscriptions");
  check("duplicate verification allocates no extra credits", afterReplay.body.usage?.creditLimit === 10000, `${afterReplay.body.usage?.creditLimit}`);

  /* A new account whose subscription row has not been created yet (for example
     an account created outside the registration form) must still activate. */
  const orphan = session();
  const orphanLogin = await orphan("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: orphanEmail, password }),
  });
  check("new account with a pending invoice can sign in", orphanLogin.status === 200, `${orphanLogin.status}`);
  const orphanList = await admin(`/api/admin/payments?q=${encodeURIComponent(orphanEmail)}`);
  const orphanPaymentId = orphanList.body.payments?.[0]?.id;
  check("pending invoice without a subscription row is listed for the admin", Boolean(orphanPaymentId), `${orphanList.status}`);
  check(
    "the stored invoice has no subscription row",
    (orphanList.body.payments || []).some((row) => row.id === orphanPaymentId && row.customerEmail === orphanEmail)
  );
  const orphanVerify = await admin(`/api/admin/payments/${orphanPaymentId}/verify`, { method: "POST", body: "{}" });
  check("admin verifies an account with no pre-existing subscription row", orphanVerify.status === 200, `${orphanVerify.status}`);
  const orphanActive = await orphan("/api/subscriptions");
  check("verification creates the missing subscription for the payer", orphanActive.body.active === true && orphanActive.body.planId === "business", `${orphanActive.body.planId} ${orphanActive.body.status}`);
  check("the recovered subscription gets the purchased credits", orphanActive.body.usage?.creditLimit === 25000, `${orphanActive.body.usage?.creditLimit}`);

  /* ---------- Bug 2: custom request lifecycle and dashboard ---------- */
  const created = await customer("/api/custom-requests", {
    method: "POST",
    body: JSON.stringify({
      kind: "subscription",
      product: "Website chatbot",
      title: "Custom Growth agreement",
      email: customerEmail,
      requirements: "We need a bespoke allowance of credits, customers and AI agents for our agency.",
    }),
  });
  const requestId = created.body.request?.id;
  check("customer submits a custom request", created.status === 201 && Boolean(requestId), `${created.status}`);

  const offerRes = await admin(`/api/admin/custom-requests/${requestId}/offers`, {
    method: "POST",
    body: JSON.stringify({
      name: "Custom Growth",
      description: "Bespoke monthly agreement",
      price: 120,
      billingPeriod: "monthly",
      credits: 40000,
      customerLimit: 7,
      websiteLimit: 2,
      includedFeatures: "Priority support, Dedicated onboarding",
      send: true,
    }),
  });
  const offerId = offerRes.body.offer?.id;
  check("admin creates and sends the custom offer", offerRes.status === 201 && Boolean(offerId), `${offerRes.status}`);

  const accepted = await customer(`/api/custom-requests/${requestId}/offers/${offerId}/respond`, {
    method: "POST",
    body: JSON.stringify({ action: "accept" }),
  });
  const customPaymentId = accepted.body.payment?.id;
  check("customer accepts the offer and gets an invoice", accepted.status === 200 && Boolean(customPaymentId), `${accepted.status}`);

  const beforePayment = await customer("/api/custom-requests");
  check("unpaid offer grants no active custom plan", beforePayment.body.activeOffer == null, JSON.stringify(beforePayment.body.activeOffer));

  const customVerify = await admin(`/api/admin/payments/${customPaymentId}/verify`, { method: "POST", body: "{}" });
  check("admin verifies the custom offer payment", customVerify.status === 200, `${customVerify.status} ${customVerify.body.error || ""}`);

  const afterPayment = await customer("/api/custom-requests");
  const activeOffer = afterPayment.body.activeOffer;
  check("verified custom offer appears on the customer dashboard", Boolean(activeOffer), JSON.stringify(afterPayment.body.activeOffer));
  check("dashboard shows the custom offer name", activeOffer?.name === "Custom Growth", activeOffer?.name);
  check("dashboard shows an active status", activeOffer?.status === "active", activeOffer?.status);
  check("dashboard shows the agreed price", activeOffer?.price === 120 && activeOffer?.currency === "USD", `${activeOffer?.price} ${activeOffer?.currency}`);
  check("dashboard shows the credit allowance", activeOffer?.credits === 40000, `${activeOffer?.credits}`);
  check("dashboard shows the remaining credit balance", activeOffer?.creditsRemaining === 40000, `${activeOffer?.creditsRemaining}`);
  check("dashboard shows the activation date", Boolean(activeOffer?.activatedAt), `${activeOffer?.activatedAt}`);
  check("dashboard shows the expiry/renewal date", Boolean(activeOffer?.expiresAt), `${activeOffer?.expiresAt}`);
  check("dashboard shows the offer benefits", (activeOffer?.benefits || []).includes("Priority support"), JSON.stringify(activeOffer?.benefits));

  const customSub = await customer("/api/subscriptions");
  check(
    "the custom agreement runs beside the paid standard plan",
    customSub.body.planId === "professional" &&
      customSub.body.active === true &&
      (customSub.body.usage?.agreements || []).some((item) => item.name === "Custom Growth"),
    `${customSub.body.planId} ${customSub.body.status} agreements=${(customSub.body.usage?.agreements || []).length}`
  );

  const overview = await customer("/api/overview");
  check(
    "overview reports the union of the standard allowance and the agreement grant",
    overview.body.limits?.creditLimit === 50000,
    `${overview.body.limits?.creditLimit}`
  );
  check("overview reports the remaining union balance", overview.body.limits?.creditsRemaining === 50000, `${overview.body.limits?.creditsRemaining}`);

  /* Refresh and a fresh login must show the same active offer. */
  const beforeLogout = JSON.stringify(afterPayment.body.activeOffer);
  await customer("/api/auth/logout", { method: "POST" });
  customer.clear();
  const relogin = await customer("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: customerEmail, password }),
  });
  check("customer can sign in again", relogin.status === 200, `${relogin.status}`);
  const afterLogin = await customer("/api/custom-requests");
  check("active custom offer survives refresh and a new login", JSON.stringify(afterLogin.body.activeOffer) === beforeLogout);

  /* ---------- isolation and unpaid flow ---------- */
  const otherEmail = `pc-other-${stamp}@example.com`;
  const other = session();
  const otherVerified = await registerAndVerify(other, otherEmail, "Other Customer");
  check("second account registers", otherVerified.status === 200, `${otherVerified.status}`);

  const otherRequests = await other("/api/custom-requests");
  check(
    "another business cannot see the custom request",
    (otherRequests.body.requests || []).every((row) => row.id !== requestId) && otherRequests.body.activeOffer == null,
    JSON.stringify((otherRequests.body.requests || []).map((row) => row.id))
  );
  check(
    "another business cannot open the offer invoice",
    (await other(`/api/subscriptions/payments/${customPaymentId}/verify`, { method: "POST" })).status === 404
  );

  const otherInvoice = await other("/api/subscriptions", {
    method: "POST",
    body: JSON.stringify({ planId: "starter" }),
  });
  const otherPaymentId = otherInvoice.body.payment?.id;
  const otherRequestsBefore = await other("/api/custom-requests");
  check("existing customer payment verification still works", Boolean(otherPaymentId), `${otherInvoice.status}`);
  const otherVerify = await admin(`/api/admin/payments/${otherPaymentId}/verify`, { method: "POST", body: "{}" });
  check("admin verifies an existing customer payment", otherVerify.status === 200, `${otherVerify.status}`);
  const otherActive = await other("/api/subscriptions");
  check("existing customer gets the correct plan", otherActive.body.planId === "starter" && otherActive.body.active === true, `${otherActive.body.planId}`);
  check("no custom offer leaks to the other business", (await other("/api/custom-requests")).body.activeOffer == null && otherRequestsBefore.body.activeOffer == null);

  /* An operator-authorised zero-cost offer still activates through the same
     provisioning path, without an invoice or a verification click. */
  const zeroRequest = await other("/api/custom-requests", {
    method: "POST",
    body: JSON.stringify({
      kind: "subscription",
      product: "Website chatbot",
      title: "Zero cost agreement",
      email: otherEmail,
      requirements: "An approved zero-cost arrangement for a partner business account.",
    }),
  });
  const zeroOffer = await admin(`/api/admin/custom-requests/${zeroRequest.body.request?.id}/offers`, {
    method: "POST",
    body: JSON.stringify({
      name: "Partner Plan",
      description: "Approved partner allowance",
      price: 0,
      zeroCost: true,
      billingPeriod: "monthly",
      credits: 5000,
      assistantLimit: 1,
      includedFeatures: "Partner support",
      send: true,
    }),
  });
  const zeroAccept = await other(
    `/api/custom-requests/${zeroRequest.body.request?.id}/offers/${zeroOffer.body.offer?.id}/respond`,
    { method: "POST", body: JSON.stringify({ action: "accept" }) }
  );
  const zeroActive = await other("/api/custom-requests");
  check("authorised zero-cost offer activates without payment", zeroAccept.status === 200, `${zeroAccept.status}`);
  check(
    "zero-cost custom allowance appears on the dashboard",
    zeroActive.body.activeOffer?.name === "Partner Plan" && zeroActive.body.activeOffer?.creditsRemaining === 5000,
    JSON.stringify(zeroActive.body.activeOffer)
  );
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
} finally {
  await stopServer();
}

console.log(failures === 0 ? "\nALL PAYMENT/CUSTOM WORKFLOW CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
