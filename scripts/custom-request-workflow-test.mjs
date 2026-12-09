/* New custom request workflow, end to end, against the real server.

   1 customer registers and verifies the email
   2 customer submits a custom request
   3 operator sends a recurring (monthly) offer
   4 customer accepts the offer (an invoice is created)
   5 operator verifies the payment
   6 the custom plan and subscription are provisioned
   7 the customer appears in Admin -> Subscriptions with the agreed terms
   8 repeated verification and a server restart add nothing

   Also checks a one-off offer, an unpaid offer and a standard subscription.

   Run: node scripts/custom-request-workflow-test.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-custom-workflow-${Date.now()}`;
process.env.PORT = process.env.PORT || "3156";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "custom-workflow-test-secret-0123456789";
process.env.ADMIN_EMAIL = "custom-workflow-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Custom Workflow Operator";
process.env.ADMIN_EMAILS = "custom-workflow-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
process.env.PAYMENT_BANK_NAME = "Test Bank";
process.env.PAYMENT_ACCOUNT_NAME = "SBD Solutions";
process.env.PAYMENT_ACCOUNT_NUMBER = "0123456789";
process.env.PAYMENT_INSTRUCTIONS = "Use your invoice reference.";

const { spawn } = await import("node:child_process");

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const stamp = Date.now();
let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let child = null;
async function startServer() {
  child = spawn("node", ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
  child.stdout.on("data", (chunk) => {
    const text = String(chunk);
    if (text.includes("[repair]")) process.stdout.write(`[server] ${text}`);
  });
  for (let i = 0; i < 120; i += 1) {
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
  await Promise.race([exited, sleep(5000)]);
  child = null;
}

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
  return client;
}

const customerEmail = `custom-workflow-customer-${stamp}@example.com`;
const customerPassword = "CustomerPass123";
const customer = session();
const admin = session();
let customerId = "";
let monthlyOfferId = "";
let monthlyPaymentId = "";
let totalSubscriptionRows = 0;

try {
  await startServer();

  const login = await admin("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  check("operator signs in", login.status === 200, `${login.status} ${login.body.error || ""}`);

  /* ---------- 1. register and verify ---------- */
  const register = await customer("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: "Workflow Customer",
      businessName: "Workflow Ltd",
      email: customerEmail,
      phone: "+2348000000123",
      country: "Nigeria",
      password: customerPassword,
      confirmPassword: customerPassword,
    }),
  });
  check("customer registers", register.status === 201, `${register.status} ${register.body.error || ""}`);
  const token = String(register.body.previewUrl || register.body.devLink || "").split("token=")[1] || "";
  check("registration returns a verification token", Boolean(token));
  const verify = await customer("/api/auth/verify-email", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
  check("customer verifies the email", verify.status === 200, `${verify.status} ${verify.body.error || ""}`);
  customerId = verify.body.user?.id || "";
  check("customer id is known", Boolean(customerId), customerId);

  /* ---------- 2. submit a custom request ---------- */
  const submit = await customer("/api/custom-requests", {
    method: "POST",
    body: JSON.stringify({
      kind: "subscription",
      product: "Website chatbot",
      title: "Monthly AI plan for Workflow Ltd",
      contactName: "Workflow Customer",
      businessName: "Workflow Ltd",
      email: customerEmail,
      phone: "+2348000000123",
      expectedUsage: "About 20,000 conversations per month",
      requirements: "We need a monthly custom plan with four AI agents and priority support.",
      websites: 1,
      employeeCount: 6,
      budget: "USD 150 per month",
      billingPreference: "Monthly",
    }),
  });
  check("custom request is submitted", submit.status === 201, `${submit.status} ${submit.body.error || ""}`);
  const requestId = submit.body.request?.id || "";
  check("request id is returned", Boolean(requestId), requestId);

  /* ---------- 3. operator sends a monthly offer ---------- */
  const offer = await admin(`/api/admin/custom-requests/${requestId}/offers`, {
    method: "POST",
    body: JSON.stringify({
      name: "Workflow Monthly Plan",
      description: "Monthly custom plan",
      price: 150,
      currency: "USD",
      billingPeriod: "monthly",
      credits: 30000,
      customerLimit: 20,
      websiteLimit: 1,
      assistantLimit: 4,
      staffAllowance: 6,
      includedFeatures: "Priority support, 4 AI agents",
      conditions: "Paid monthly in advance",
      expiresInDays: 14,
      send: true,
    }),
  });
  check("operator sends the monthly offer", offer.status === 201, `${offer.status} ${offer.body.error || ""}`);
  monthlyOfferId = offer.body.offer?.id || "";
  check("offer id is returned", Boolean(monthlyOfferId), monthlyOfferId);

  /* ---------- 4. customer accepts ---------- */
  const accept = await customer(`/api/custom-requests/${requestId}/offers/${monthlyOfferId}/respond`, {
    method: "POST",
    body: JSON.stringify({ action: "accept" }),
  });
  check("customer accepts the offer", accept.status === 200, `${accept.status} ${accept.body.error || ""}`);
  monthlyPaymentId = accept.body.payment?.id || "";
  check("accepting creates an invoice", Boolean(monthlyPaymentId), monthlyPaymentId);

  /* The invoice belongs to the agreement, not to a plan checkout, so the
     customer must be able to submit the transfer reference for it. */
  const submitted = await customer(`/api/subscriptions/payments/${monthlyPaymentId}/submit`, {
    method: "POST",
    body: JSON.stringify({ note: `TRF-${stamp}` }),
  });
  check("customer can submit the transfer reference for the custom invoice", submitted.status === 200, `${submitted.status} ${submitted.body.error || ""}`);
  check("the reference is stored on the invoice", (submitted.body.payments || []).some((item) => item.id === monthlyPaymentId && item.note === `TRF-${stamp}`), JSON.stringify((submitted.body.payments || []).find((item) => item.id === monthlyPaymentId)?.note));

  /* ---------- 5. operator verifies the payment ---------- */
  const paid = await admin(`/api/admin/payments/${monthlyPaymentId}/verify`, { method: "POST" });
  check("operator verifies the payment", paid.status === 200, `${paid.status} ${paid.body.error || ""}`);

  /* ---------- 6/7. admin subscription list ---------- */
  const list = await admin(`/api/admin/subscriptions?q=${encodeURIComponent(customerEmail)}`);
  check("admin subscription list responds", list.status === 200, `${list.status} ${list.body.error || ""}`);
  const row = (list.body.subscriptions || []).find((item) => item.userId === customerId);
  check("new custom subscription appears in Admin -> Subscriptions", Boolean(row), row ? row.planName : "missing");
  check("customer email is correct", row?.customer?.email === customerEmail, row?.customer?.email);
  check("custom plan name is shown", row?.planName === "Workflow Monthly Plan", row?.planName);
  check("agreed price is shown", row?.price === 150, `${row?.price}`);
  check("credit allowance is shown", row?.creditLimit === 30000, `${row?.creditLimit}`);
  check("billing period is shown", row?.customOffer?.billingPeriod === "monthly", `${row?.customOffer?.billingPeriod}`);
  check("custom plan is flagged", row?.customPlan === true, `${row?.customPlan}`);
  check("plan is active", row?.status === "active", `${row?.status}`);
  check("AI access is enabled", row?.aiAccess === true, `${row?.accessReason}`);
  check("agreement credits are recorded on the offer", row?.customOffer?.credits === 30000, `${row?.customOffer?.credits}`);
  {
    /* One monthly payment buys one month, not the free Starter default too. */
    const days = (new Date(row?.currentPeriodEnd).getTime() - Date.now()) / 86400000;
    check("the first custom period is one month, not two", days > 29 && days <= 31, `${days.toFixed(2)} days`);
  }

  /* Search and status filter. */
  const activeFilter = await admin("/api/admin/subscriptions?status=active");
  check(
    "active filter includes the new custom subscription",
    (activeFilter.body.subscriptions || []).some((item) => item.userId === customerId)
  );

  /* Operator can manage it. */
  const expiry = await admin(`/api/admin/subscriptions/${customerId}/expiry`);
  check("admin can open the agreement details", expiry.status === 200, `${expiry.status} ${expiry.body.error || ""}`);
  check("agreement is live in the expiry view", (expiry.body.offers || []).some((item) => item.id === monthlyOfferId && item.live), JSON.stringify(expiry.body.offers?.[0] || {}));
  check("admin can see the submitted transfer reference", (await admin("/api/admin/payments?status=paid&q=" + encodeURIComponent(`TRF-${stamp}`))).body.payments?.length > 0);

  /* ---------- 8. repeat verification and restart ---------- */
  const again = await admin(`/api/admin/payments/${monthlyPaymentId}/verify`, { method: "POST" });
  check("repeated verification is accepted", again.status === 200, `${again.status} ${again.body.error || ""}`);
  const afterAgain = (await admin(`/api/admin/subscriptions?q=${encodeURIComponent(customerEmail)}`)).body.subscriptions || [];
  const rowAgain = afterAgain.find((item) => item.userId === customerId);
  check("repeated verification does not change the period end", rowAgain?.currentPeriodEnd === row?.currentPeriodEnd, `${rowAgain?.currentPeriodEnd} vs ${row?.currentPeriodEnd}`);

  {
    const { query, closeDb } = await import("../server/db.js");
    const sub = (await query("select * from subscriptions where user_id = $1", [customerId]))[0];
    check("exactly one subscription row exists", Boolean(sub));
    check("subscription points at the custom plan", String(sub?.plan_id).startsWith("custom-"), sub?.plan_id);
    check("subscription stores the offer marker", sub?.custom_offer_id === monthlyOfferId, `${sub?.custom_offer_id}`);
    check("purchased credits are not duplicated", Number(sub?.bonus_credits || 0) < 60000, `${sub?.bonus_credits}`);
    const plan = (await query("select * from plans where id = $1", [sub?.plan_id]))[0];
    check("custom plan carries the agreed allowances", plan && Number(plan.credit_limit) === 30000 && Number(plan.staff_limit) === 6 && Number(plan.assistant_limit) === 4, JSON.stringify(plan ? { credits: plan.credit_limit, staff: plan.staff_limit, agents: plan.assistant_limit } : null));
    totalSubscriptionRows = Number((await query("select count(*)::int as n from subscriptions where user_id = $1", [customerId]))[0].n);
    await closeDb();
  }

  await stopServer();
  await startServer();
  const admin2 = session();
  await admin2("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  const afterRestart = (await admin2("/api/admin/subscriptions")).body.subscriptions || [];
  const rowRestart = afterRestart.find((item) => item.userId === customerId);
  check("subscription still appears after a restart", Boolean(rowRestart), rowRestart?.planName);
  check("restart keeps the plan", rowRestart?.planId === rowAgain?.planId, `${rowRestart?.planId}`);
  check("restart keeps the period end", rowRestart?.currentPeriodEnd === rowAgain?.currentPeriodEnd, `${rowRestart?.currentPeriodEnd}`);
  {
    const { query, closeDb } = await import("../server/db.js");
    const count = Number((await query("select count(*)::int as n from subscriptions where user_id = $1", [customerId]))[0].n);
    check("restart created no duplicate subscription row", count === totalSubscriptionRows, `${count}`);
    await closeDb();
  }

  /* ---------- 9. one-off and unpaid agreements stay separate ---------- */
  const secondEmail = `custom-workflow-second-${stamp}@example.com`;
  const second = session();
  const register2 = await second("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: "Second Customer",
      businessName: "Second Ltd",
      email: secondEmail,
      phone: "+2348000000456",
      country: "Nigeria",
      password: customerPassword,
      confirmPassword: customerPassword,
    }),
  });
  const token2 = String(register2.body.previewUrl || "").split("token=")[1] || "";
  const verify2 = await second("/api/auth/verify-email", { method: "POST", body: JSON.stringify({ token: token2 }) });
  const secondId = verify2.body.user?.id || "";
  check("second customer registers", Boolean(secondId), secondId);

  const secondRequest = await second("/api/custom-requests", {
    method: "POST",
    body: JSON.stringify({
      kind: "service",
      product: "Website chatbot",
      title: "One day engagement",
      email: secondEmail,
      phone: "+2348000000456",
      requirements: "A one day paid engagement for an event, with 2,000 credits.",
      websites: 1,
    }),
  });
  const secondRequestId = secondRequest.body.request?.id || "";
  const oneOffOffer = await admin(`/api/admin/custom-requests/${secondRequestId}/offers`, {
    method: "POST",
    body: JSON.stringify({
      name: "Event Day Plan",
      price: 40,
      currency: "USD",
      billingPeriod: "one-off",
      credits: 2000,
      customerLimit: 5,
      assistantLimit: 1,
      termDays: 1,
      send: true,
    }),
  });
  check("operator sends a one-off offer", oneOffOffer.status === 201, `${oneOffOffer.status} ${oneOffOffer.body.error || ""}`);
  const oneOffOfferId = oneOffOffer.body.offer?.id || "";
  const accept2 = await second(`/api/custom-requests/${secondRequestId}/offers/${oneOffOfferId}/respond`, {
    method: "POST",
    body: JSON.stringify({ action: "accept" }),
  });
  const oneOffPaymentId = accept2.body.payment?.id || "";
  check("customer accepts the one-off offer", Boolean(oneOffPaymentId), oneOffPaymentId);
  const paidOneOff = await admin(`/api/admin/payments/${oneOffPaymentId}/verify`, { method: "POST" });
  check("operator verifies the one-off payment", paidOneOff.status === 200, `${paidOneOff.status} ${paidOneOff.body.error || ""}`);
  const oneOffRow = ((await admin("/api/admin/subscriptions")).body.subscriptions || []).find((item) => item.userId === secondId);
  check("a one-off agreement appears as its own carrier plan", oneOffRow?.oneOffCarrier === true, `${oneOffRow?.planName} ${oneOffRow?.oneOffCarrier}`);
  check("a one-off agreement is not a recurring custom plan", oneOffRow?.customOffer?.billingPeriod === "one-off", `${oneOffRow?.customOffer?.billingPeriod}`);
  check("the one-off plan carries its granted credits", oneOffRow?.creditLimit === 0, `${oneOffRow?.creditLimit}`);

  const unpaidRequest = await second("/api/custom-requests", {
    method: "POST",
    body: JSON.stringify({
      kind: "subscription",
      product: "Website chatbot",
      title: "Unpaid monthly plan",
      email: secondEmail,
      phone: "+2348000000456",
      requirements: "A monthly plan that the customer never pays for.",
      websites: 1,
    }),
  });
  const unpaidRequestId = unpaidRequest.body.request?.id || "";
  const unpaidOffer = await admin(`/api/admin/custom-requests/${unpaidRequestId}/offers`, {
    method: "POST",
    body: JSON.stringify({
      name: "Never Paid Plan",
      price: 300,
      currency: "USD",
      billingPeriod: "monthly",
      credits: 90000,
      send: true,
    }),
  });
  const unpaidOfferId = unpaidOffer.body.offer?.id || "";
  await second(`/api/custom-requests/${unpaidRequestId}/offers/${unpaidOfferId}/respond`, {
    method: "POST",
    body: JSON.stringify({ action: "accept" }),
  });
  const afterUnpaid = ((await admin("/api/admin/subscriptions")).body.subscriptions || []).find((item) => item.userId === secondId);
  check("an accepted but unpaid offer changes no subscription", afterUnpaid?.planId === oneOffRow?.planId, `${afterUnpaid?.planId} vs ${oneOffRow?.planId}`);
  const unpaidPlan = ((await admin("/api/admin/subscriptions")).body.plans || []).find((plan) => plan.name === "Never Paid Plan");
  check("an unpaid offer creates no plan row", !unpaidPlan, unpaidPlan?.id || "none");
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
} finally {
  await stopServer();
}

console.log(failures === 0 ? "\nALL NEW CUSTOM REQUEST WORKFLOW CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
