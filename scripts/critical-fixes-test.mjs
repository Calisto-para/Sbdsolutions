/* End-to-end checks for the two reported problems.

   1. Talk to Human: the owner is notified, the assigned support representative
      is notified too, an unassigned request only alerts the owner, the
      notification opens the exact conversation, another business never sees it,
      and repeated clicks never duplicate a notification.
   2. Custom requests: a one-off offer grants the agreed credits on top of the
      customer's existing plan without losing existing credits, allowances are
      applied, the customer and the administrator dashboards agree, duplicate
      verification grants nothing twice, a zero-cost offer activates once, an
      unpaid offer grants nothing, and a fresh login keeps every number.

   Run:  node scripts/critical-fixes-test.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-critical-${Date.now()}`;
process.env.PORT = process.env.PORT || "3156";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "critical-fixes-secret-0123456789";
process.env.ADMIN_EMAIL = "critical-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Critical Operator";
process.env.ADMIN_EMAILS = "critical-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
process.env.PAYMENT_BANK_NAME = "Test Bank";
process.env.PAYMENT_ACCOUNT_NAME = "SBD Solutions";
process.env.PAYMENT_ACCOUNT_NUMBER = "0123456789";
process.env.PAYMENT_INSTRUCTIONS = "Use your invoice reference.";

const { spawn } = await import("node:child_process");
const fs = (await import("node:fs")).default;
const bcrypt = (await import("bcryptjs")).default;

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const stamp = Date.now();
const password = "StrongPass123!";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- schema and seed (before the server owns the database) -------- */
const hash = await bcrypt.hash(password, 10);
const schema = fs.readFileSync("server/schema.sql", "utf8");
const seed = {};
{
  const { query, one, closeDb } = await import("../server/db.js");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }

  const makeBusiness = async (key, label) => {
    const user = await one(
      `insert into users (full_name, business_name, email, phone, country, password_hash, role, email_verified_at)
       values ($1, $2, $3, '+2348000000000', 'Nigeria', $4, 'client', now())
       returning *`,
      [`${label} Owner`, `${label} Ltd`, `critical-${key}-${stamp}@example.com`, hash]
    );
    await query(
      `insert into businesses (user_id, name, support_email) values ($1, $2, $3)`,
      [user.id, `${label} Ltd`, user.email]
    );
    const publicKey = `${key}crit${stamp}`.padEnd(32, "0").slice(0, 32);
    const assistant = await one(
      `insert into assistants (user_id, name, business_description, greeting, public_key, is_active)
       values ($1, $2, 'We help customers.', 'Hi!', $3, true) returning *`,
      [user.id, `${label} Assistant`, publicKey]
    );
    return { user, assistant, publicKey };
  };

  seed.a = await makeBusiness("a", "Alpha");
  seed.b = await makeBusiness("b", "Beta");

  /* Both businesses are on a paid Starter plan. Human support and the AI agent
     are paid services, and the boot repair keeps a standard plan only when a
     verified plan payment exists. */
  for (const [key, entry] of Object.entries(seed)) {
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
       values ($1, 'starter', 'active', true, now() + interval '30 days')`,
      [entry.user.id]
    );
    await query(
      `insert into payments (user_id, plan_id, amount, currency, status, method, kind, reference, verified_at)
       values ($1,'starter',15,'USD','paid','card','plan',$2, now())`,
      [entry.user.id, `critical-pay-${key}-${stamp}`]
    );
  }

  /* An active support representative of business A. */
  const staffUser = await one(
    `insert into users (full_name, business_name, email, phone, country, password_hash, role, email_verified_at)
     values ('Rita Rep', 'Alpha Ltd', $1, '+2348000000001', 'Nigeria', $2, 'staff', now())
     returning *`,
    [`critical-staff-${stamp}@example.com`, hash]
  );
  const staffRow = await one(
    `insert into staff_members (owner_id, user_id, email, full_name, role, permissions, status, accepted_at)
     values ($1, $2, $3, 'Rita Rep', 'manager', $4::jsonb, 'active', now())
     returning *`,
    [
      seed.a.user.id,
      staffUser.id,
      staffUser.email,
      JSON.stringify({ canViewAllQueue: true, canAssign: true, canResolve: true }),
    ]
  );
  seed.staff = { user: staffUser, row: staffRow };

  /* A conversation that already belongs to the representative. The visitor's
     next "Talk to a Human" must reach both the owner and Rita. */
  seed.assignedConversation = await one(
    `insert into conversations (user_id, assistant_id, title, channel, status, visitor_key,
                                human_assigned_to, assigned_staff_member_id, last_message_at)
     values ($1, $2, 'Website chat', 'widget', 'ai_active', $3, $4, $5, now())
     returning *`,
    [seed.a.user.id, seed.a.assistant.id, `visitor-assigned-${stamp}`, staffUser.id, staffRow.id]
  );

  /* An unassigned conversation of business A: only the owner is alerted. */
  seed.unassignedConversation = await one(
    `insert into conversations (user_id, assistant_id, title, channel, status, visitor_key, last_message_at)
     values ($1, $2, 'Website chat', 'widget', 'ai_active', $3, now())
     returning *`,
    [seed.a.user.id, seed.a.assistant.id, `visitor-unassigned-${stamp}`]
  );

  /* A conversation belonging to another business, to prove isolation. */
  seed.otherConversation = await one(
    `insert into conversations (user_id, assistant_id, title, channel, status, visitor_key, last_message_at)
     values ($1, $2, 'Website chat', 'widget', 'ai_active', $3, now())
     returning *`,
    [seed.b.user.id, seed.b.assistant.id, `visitor-beta-${stamp}`]
  );

  await closeDb();
}

/* ---------- server helpers ------------------------------------------------ */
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

const widget = async (key, path, body) => {
  const response = await fetch(`${BASE}/api/widget/${key}${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: response.status, body: data };
};

const notesFor = (centre, conversationId, kind = "human_request") =>
  (centre.body.notifications || []).filter(
    (row) => row.kind === kind && row.conversationId === conversationId
  );

const tokenFrom = (url) => new URL(String(url || "http://x/?token=")).searchParams.get("token") || "";

async function registerCustomer(client, email, name) {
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
  const ownerA = session();
  const ownerB = session();
  const staffA = session();

  check(
    "operator signs in",
    (await admin("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
    })).status === 200
  );
  for (const [client, key] of [[ownerA, "a"], [ownerB, "b"]]) {
    const login = await client("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: seed[key].user.email, password }),
    });
    check(`business ${key.toUpperCase()} signs in`, login.status === 200, `${login.status}`);
  }
  const staffLogin = await staffA("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: seed.staff.user.email, password }),
  });
  check("support representative signs in", staffLogin.status === 200, `${staffLogin.status} ${staffLogin.body.error || ""}`);

  /* ================= 1. Talk to Human notifications ================= */
  const assigned = seed.assignedConversation;
  const request = await widget(seed.a.publicKey, `/conversation/${assigned.id}/human`, {
    visitorId: assigned.visitor_key,
  });
  check(
    "Talk to a Human creates the waiting support request",
    request.status === 200 && request.body.status === "human_requested",
    `${request.status} ${request.body.status || ""}`
  );

  const ownerNotes = notesFor(await ownerA("/api/notifications"), assigned.id);
  check("the owner receives the human request notification", ownerNotes.length === 1, `${ownerNotes.length}`);
  check(
    "the owner notification opens the exact conversation",
    ownerNotes[0]?.link === `/dashboard?tab=live&conversation=${assigned.id}`,
    ownerNotes[0]?.link
  );
  check(
    "the owner notification records a real delivery outcome",
    typeof ownerNotes[0]?.pushStatus === "string" && ownerNotes[0].pushStatus.length > 0,
    ownerNotes[0]?.pushStatus
  );

  const staffNotes = notesFor(await staffA("/api/notifications"), assigned.id);
  check("the assigned representative receives it too", staffNotes.length === 1, `${staffNotes.length}`);
  check(
    "the representative notification opens the same conversation",
    staffNotes[0]?.link === `/dashboard?tab=live&conversation=${assigned.id}`,
    staffNotes[0]?.link
  );

  /* The link must actually open the thread for both recipients. */
  const ownerOpen = await ownerA(`/api/live/conversations/${assigned.id}`);
  check(
    "the owner can open the notified conversation",
    ownerOpen.status === 200 && ownerOpen.body.conversation?.id === assigned.id,
    `${ownerOpen.status}`
  );
  const staffOpen = await staffA(`/api/live/conversations/${assigned.id}`);
  check(
    "the representative can open the notified conversation",
    staffOpen.status === 200 && staffOpen.body.conversation?.id === assigned.id,
    `${staffOpen.status}`
  );

  /* A repeated click or a refresh must not announce the same request twice. */
  await widget(seed.a.publicKey, `/conversation/${assigned.id}/human`, { visitorId: assigned.visitor_key });
  const ownerNotesAgain = notesFor(await ownerA("/api/notifications"), assigned.id);
  const staffNotesAgain = notesFor(await staffA("/api/notifications"), assigned.id);
  check("a repeated request does not duplicate the owner's notification", ownerNotesAgain.length === 1, `${ownerNotesAgain.length}`);
  check("a repeated request does not duplicate the representative's notification", staffNotesAgain.length === 1, `${staffNotesAgain.length}`);

  /* Unassigned request: the owner is alerted; the representative is not sent a
     private copy of a conversation that is not theirs. */
  const unassigned = seed.unassignedConversation;
  const unassignedRequest = await widget(seed.a.publicKey, `/conversation/${unassigned.id}/human`, {
    visitorId: unassigned.visitor_key,
  });
  check("an unassigned request is accepted", unassignedRequest.status === 200, `${unassignedRequest.status}`);
  const unassignedOwner = notesFor(await ownerA("/api/notifications"), unassigned.id);
  check("an unassigned request alerts the owner", unassignedOwner.length === 1, `${unassignedOwner.length}`);
  const unassignedStaff = notesFor(await staffA("/api/notifications"), unassigned.id);
  check("an unassigned request is not pushed to the wrong representative", unassignedStaff.length === 0, `${unassignedStaff.length}`);
  const queue = await staffA("/api/live/conversations?filter=waiting");
  check(
    "an unassigned request is visible in the support inbox",
    (queue.body.conversations || []).some((row) => row.id === unassigned.id),
    `${(queue.body.conversations || []).length} waiting`
  );

  /* Assignment of the unassigned request notifies that representative. */
  const assign = await ownerA(`/api/live/conversations/${unassigned.id}/assign`, {
    method: "POST",
    body: JSON.stringify({ staffId: seed.staff.row.id }),
  });
  check("the owner can assign the request to a representative", assign.status === 200, `${assign.status} ${assign.body.error || ""}`);
  const assignmentNotes = notesFor(await staffA("/api/notifications"), unassigned.id, "staff_assignment");
  check("the assigned representative is notified of the assignment", assignmentNotes.length === 1, `${assignmentNotes.length}`);

  /* Tenant isolation. */
  const ownerBNotes = (await ownerB("/api/notifications")).body.notifications || [];
  check(
    "another business never receives these notifications",
    !ownerBNotes.some((row) => row.conversationId === assigned.id || row.conversationId === unassigned.id),
    JSON.stringify(ownerBNotes.map((row) => row.kind))
  );
  const otherRequest = await widget(seed.b.publicKey, `/conversation/${seed.otherConversation.id}/human`, {
    visitorId: seed.otherConversation.visitor_key,
  });
  check("the other business can run its own human request", otherRequest.status === 200, `${otherRequest.status}`);
  const alphaAfterBeta = await ownerA("/api/notifications");
  check(
    "business A does not receive business B's alert",
    notesFor(alphaAfterBeta, seed.otherConversation.id).length === 0
  );
  const betaNotes = notesFor(await ownerB("/api/notifications"), seed.otherConversation.id);
  check("business B receives its own alert", betaNotes.length === 1, `${betaNotes.length}`);

  /* ================= 2. Custom offers: credits and activation ================= */
  const customerEmail = `critical-customer-${stamp}@example.com`;
  const customer = session();
  const registered = await registerCustomer(customer, customerEmail, "Custom Customer");
  check("customer registers and verifies", registered.status === 200, `${registered.status}`);

  const planInvoice = await customer("/api/subscriptions", {
    method: "POST",
    body: JSON.stringify({ planId: "professional" }),
  });
  await admin(`/api/admin/payments/${planInvoice.body.payment?.id}/verify`, { method: "POST", body: "{}" });
  const afterPlan = await customer("/api/subscriptions");
  check("the customer starts on the Professional plan", afterPlan.body.planId === "professional", `${afterPlan.body.planId}`);
  check("the plan credits are allocated", afterPlan.body.usage?.creditLimit === 10000, `${afterPlan.body.usage?.creditLimit}`);

  /* Existing, valid credits that must survive the custom offer. */
  const pack = await admin("/api/admin/credit-packages", {
    method: "POST",
    body: JSON.stringify({ name: "Critical pack", credits: 1000, price: 5 }),
  });
  const packPurchase = await customer(`/api/subscriptions/credits/${pack.body.package?.id}/purchase`, {
    method: "POST",
    body: JSON.stringify({ country: "NG" }),
  });
  await admin(`/api/admin/payments/${packPurchase.body.payment?.id}/verify`, { method: "POST", body: "{}" });
  const beforeOffer = await customer("/api/usage");
  check("existing purchased credits are recorded before the offer", beforeOffer.body.credits?.allowance === 11000, `${beforeOffer.body.credits?.allowance}`);

  const customRequest = await customer("/api/custom-requests", {
    method: "POST",
    body: JSON.stringify({
      kind: "service",
      product: "Website chatbot",
      title: "Extra agents and credits",
      email: customerEmail,
      requirements: "We need 15 AI agents and 40,000 extra SBD AI credits on top of our current plan.",
    }),
  });
  const requestId = customRequest.body.request?.id;
  check("the customer submits a custom request", customRequest.status === 201 && Boolean(requestId), `${customRequest.status}`);

  const offerResponse = await admin(`/api/admin/custom-requests/${requestId}/offers`, {
    method: "POST",
    body: JSON.stringify({
      name: "Extra agents and credits deal",
      description: "One-off engagement",
      price: 100,
      currency: "USD",
      billingPeriod: "one-off",
      credits: 40000,
      websiteLimit: 15,
      assistantLimit: 15,
      includedFeatures: "Priority support",
      send: true,
    }),
  });
  const offerId = offerResponse.body.offer?.id;
  check("the operator creates the one-off offer", offerResponse.status === 201 && Boolean(offerId), `${offerResponse.status} ${offerResponse.body.error || ""}`);

  const accepted = await customer(`/api/custom-requests/${requestId}/offers/${offerId}/respond`, {
    method: "POST",
    body: JSON.stringify({ action: "accept" }),
  });
  const customPaymentId = accepted.body.payment?.id;
  check("the customer accepts and gets an invoice", accepted.status === 200 && Boolean(customPaymentId), `${accepted.status}`);

  const acceptedUsage = await customer("/api/usage");
  const unpaidOffer = await customer("/api/custom-requests");
  check(
    "an accepted but unpaid offer grants no credits",
    acceptedUsage.body.credits?.allowance === 11000,
    `${acceptedUsage.body.credits?.allowance}`
  );
  check("an accepted but unpaid offer is not shown as active", unpaidOffer.body.activeOffer == null);

  /* The operator's payment list and custom-request detail must load with a
     custom invoice waiting, not fail with a generic error. */
  const pendingList = await admin("/api/admin/payments?status=pending");
  check(
    "the operator's payment dashboard loads the custom invoice",
    pendingList.status === 200 &&
      (pendingList.body.payments || []).some((row) => row.id === customPaymentId),
    `${pendingList.status} ${pendingList.body.error || ""}`
  );
  const adminRequestDetail = await admin(`/api/admin/custom-requests/${requestId}`);
  check(
    "the operator's custom request detail loads the offer",
    adminRequestDetail.status === 200 &&
      (adminRequestDetail.body.offers || []).some((row) => row.id === offerId),
    `${adminRequestDetail.status} ${adminRequestDetail.body.error || ""}`
  );

  const verify = await admin(`/api/admin/payments/${customPaymentId}/verify`, { method: "POST", body: "{}" });
  check("the operator verifies the custom offer payment", verify.status === 200, `${verify.status} ${verify.body.error || ""}`);

  const usageAfter = await customer("/api/usage");
  check(
    "the agreed credits are added on top of the existing balance",
    usageAfter.body.credits?.allowance === 51000,
    `${usageAfter.body.credits?.allowance}`
  );
  check(
    "credits already on the account are not lost",
    usageAfter.body.credits?.purchased === 41000,
    `${usageAfter.body.credits?.purchased}`
  );
  check(
    "credits used and remaining add up",
    usageAfter.body.credits?.used === 0 && usageAfter.body.credits?.remaining === 51000,
    JSON.stringify({ used: usageAfter.body.credits?.used, remaining: usageAfter.body.credits?.remaining })
  );
  check(
    "the agreed AI agent allowance is added to the plan's agents",
    usageAfter.body.agents?.limit === 18,
    `${usageAfter.body.agents?.limit}`
  );

  const activeOffer = (await customer("/api/custom-requests")).body.activeOffer;
  check("the activated offer is shown on the customer dashboard", Boolean(activeOffer), JSON.stringify(activeOffer));
  check("the offer name is the accepted one", activeOffer?.name === "Extra agents and credits deal", activeOffer?.name);
  check("the agreed price and currency are shown", activeOffer?.price === 100 && activeOffer?.currency === "USD", `${activeOffer?.price} ${activeOffer?.currency}`);
  check("the agreed credits are shown", activeOffer?.credits === 40000 && activeOffer?.creditAllowance === 40000, `${activeOffer?.credits}/${activeOffer?.creditAllowance}`);
  check("the remaining credits are shown", activeOffer?.creditsRemaining === 41000, `${activeOffer?.creditsRemaining}`);
  check("the activation date is shown", Boolean(activeOffer?.activatedAt), `${activeOffer?.activatedAt}`);
  check("a one-off engagement does not claim a renewal date", activeOffer?.renewsAt == null, `${activeOffer?.renewsAt}`);
  check("the agreed website and agent limits are shown", activeOffer?.websiteLimit === 15 && activeOffer?.assistantLimit === 15, `${activeOffer?.websiteLimit}/${activeOffer?.assistantLimit}`);

  const subscriptionAfter = await customer("/api/subscriptions");
  check(
    "a one-off engagement keeps the recurring plan active",
    subscriptionAfter.body.planId === "professional" && subscriptionAfter.body.active === true,
    `${subscriptionAfter.body.planId}`
  );
  check(
    "the subscription reports the combined credit allowance",
    subscriptionAfter.body.usage?.creditLimit === 51000,
    `${subscriptionAfter.body.usage?.creditLimit}`
  );

  const adminUsers = await admin(`/api/admin/users?q=${encodeURIComponent(customerEmail)}`);
  const customerId = adminUsers.body.users?.[0]?.id;
  const adminDetail = await admin(`/api/admin/users/${customerId}`);
  check("the operator sees the same credit allowance", adminDetail.body.subscription?.creditsAllowance === 51000, `${adminDetail.body.subscription?.creditsAllowance}`);
  check("the operator sees the same remaining credits", adminDetail.body.subscription?.creditsRemaining === 51000, `${adminDetail.body.subscription?.creditsRemaining}`);
  check(
    "the operator sees the activated one-off agreement",
    adminDetail.body.subscription?.customOffer?.creditsGranted === 40000 &&
      adminDetail.body.subscription?.customOffer?.assistantLimit === 15,
    JSON.stringify(adminDetail.body.subscription?.customOffer)
  );

  /* Duplicate verification must never allocate twice. */
  const duplicate = await admin(`/api/admin/payments/${customPaymentId}/verify`, { method: "POST", body: "{}" });
  check(
    "verifying the same payment again reports nothing left to do",
    duplicate.status === 200 && duplicate.body.repaired === false,
    `${duplicate.status} ${JSON.stringify(duplicate.body.message || duplicate.body.error)}`
  );
  const usageAfterDuplicate = await customer("/api/usage");
  check("a repeated verification adds no credits", usageAfterDuplicate.body.credits?.allowance === 51000, `${usageAfterDuplicate.body.credits?.allowance}`);

  /* Two simultaneous verifications of a fresh offer: exactly one grants. */
  const raceRequest = await customer("/api/custom-requests", {
    method: "POST",
    body: JSON.stringify({
      kind: "service",
      product: "Website chatbot",
      title: "Race check",
      email: customerEmail,
      requirements: "A second one-off arrangement used to check duplicate verification handling.",
    }),
  });
  const raceOffer = await admin(`/api/admin/custom-requests/${raceRequest.body.request?.id}/offers`, {
    method: "POST",
    body: JSON.stringify({
      name: "Race offer",
      price: 40,
      currency: "USD",
      billingPeriod: "one-off",
      credits: 5000,
      send: true,
    }),
  });
  const raceAccept = await customer(
    `/api/custom-requests/${raceRequest.body.request?.id}/offers/${raceOffer.body.offer?.id}/respond`,
    { method: "POST", body: JSON.stringify({ action: "accept" }) }
  );
  const racePaymentId = raceAccept.body.payment?.id;
  const raceResults = await Promise.all([
    admin(`/api/admin/payments/${racePaymentId}/verify`, { method: "POST", body: "{}" }),
    admin(`/api/admin/payments/${racePaymentId}/verify`, { method: "POST", body: "{}" }),
  ]);
  /* Both calls may complete now that re-verifying a paid invoice repairs it
     instead of failing; the assertion that matters is the one below, that the
     offer's credits were granted exactly once. */
  check(
    "two simultaneous verifications do not fail the operator",
    raceResults.every((row) => row.status === 200),
    raceResults.map((row) => row.status).join(",")
  );
  const afterRace = await customer("/api/usage");
  check("the raced offer grants its credits exactly once", afterRace.body.credits?.allowance === 56000, `${afterRace.body.credits?.allowance}`);

  /* Zero-cost authorised offer. */
  const zeroRequest = await customer("/api/custom-requests", {
    method: "POST",
    body: JSON.stringify({
      kind: "service",
      product: "Website chatbot",
      title: "Partner grant",
      email: customerEmail,
      requirements: "An approved zero-cost arrangement covering extra credits for a partner.",
    }),
  });
  const zeroOffer = await admin(`/api/admin/custom-requests/${zeroRequest.body.request?.id}/offers`, {
    method: "POST",
    body: JSON.stringify({
      name: "Partner grant",
      price: 0,
      zeroCost: true,
      billingPeriod: "one-off",
      credits: 2000,
      send: true,
    }),
  });
  const zeroAccept = await customer(
    `/api/custom-requests/${zeroRequest.body.request?.id}/offers/${zeroOffer.body.offer?.id}/respond`,
    { method: "POST", body: JSON.stringify({ action: "accept" }) }
  );
  check("an authorised zero-cost offer activates without payment", zeroAccept.status === 200, `${zeroAccept.status}`);
  const afterZero = await customer("/api/usage");
  check("the zero-cost credits are granted exactly once", afterZero.body.credits?.allowance === 58000, `${afterZero.body.credits?.allowance}`);

  /* Refresh + fresh login keep every activated detail. */
  const beforeLogin = JSON.stringify({
    offer: (await customer("/api/custom-requests")).body.activeOffer,
    usage: (await customer("/api/usage")).body.credits,
  });
  await customer("/api/auth/logout", { method: "POST" });
  customer.clear();
  const relogin = await customer("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: customerEmail, password }),
  });
  check("the customer can sign in again", relogin.status === 200, `${relogin.status}`);
  const afterLogin = JSON.stringify({
    offer: (await customer("/api/custom-requests")).body.activeOffer,
    usage: (await customer("/api/usage")).body.credits,
  });
  check("a fresh login preserves the activated offer and credits", afterLogin === beforeLogin);

  /* A monthly custom subscription still provisions its own paid plan. */
  const monthlyEmail = `critical-monthly-${stamp}@example.com`;
  const monthlyCustomer = session();
  await registerCustomer(monthlyCustomer, monthlyEmail, "Monthly Customer");
  const monthlyRequest = await monthlyCustomer("/api/custom-requests", {
    method: "POST",
    body: JSON.stringify({
      kind: "subscription",
      product: "Website chatbot",
      title: "Monthly agreement",
      email: monthlyEmail,
      requirements: "A monthly agreement with its own credits and AI agent allowance.",
    }),
  });
  const monthlyOffer = await admin(`/api/admin/custom-requests/${monthlyRequest.body.request?.id}/offers`, {
    method: "POST",
    body: JSON.stringify({
      name: "Monthly agreement",
      price: 120,
      currency: "USD",
      billingPeriod: "monthly",
      credits: 25000,
      websiteLimit: 9,
      assistantLimit: 2,
      send: true,
    }),
  });
  const monthlyAccept = await monthlyCustomer(
    `/api/custom-requests/${monthlyRequest.body.request?.id}/offers/${monthlyOffer.body.offer?.id}/respond`,
    { method: "POST", body: JSON.stringify({ action: "accept" }) }
  );
  await admin(`/api/admin/payments/${monthlyAccept.body.payment?.id}/verify`, { method: "POST", body: "{}" });
  const monthlySub = await monthlyCustomer("/api/subscriptions");
  check(
    "a verified monthly custom offer activates its own plan",
    String(monthlySub.body.planId || "").startsWith("custom-") && monthlySub.body.active === true,
    `${monthlySub.body.planId} ${monthlySub.body.status}`
  );
  check(
    "the monthly agreement allocates its agreed credits",
    monthlySub.body.usage?.creditLimit === 25000,
    `${monthlySub.body.usage?.creditLimit}`
  );
  check(
    "the monthly agreement applies its agreed AI agent limit",
    monthlySub.body.usage?.assistantLimit === 2,
    `${monthlySub.body.usage?.assistantLimit}`
  );
  const monthlyOfferOnDashboard = (await monthlyCustomer("/api/custom-requests")).body.activeOffer;
  check(
    "the monthly agreement shows its price, credits and renewal date",
    monthlyOfferOnDashboard?.price === 120 &&
      monthlyOfferOnDashboard?.creditAllowance === 25000 &&
      Boolean(monthlyOfferOnDashboard?.expiresAt),
    JSON.stringify({
      price: monthlyOfferOnDashboard?.price,
      credits: monthlyOfferOnDashboard?.creditAllowance,
      expires: monthlyOfferOnDashboard?.expiresAt,
    })
  );

  /* Unpaid monthly offer grants no plan. */
  const unpaidEmail = `critical-unpaid-${stamp}@example.com`;
  const unpaidCustomer = session();
  await registerCustomer(unpaidCustomer, unpaidEmail, "Unpaid Customer");
  /* A registration carries its own starter allowance; the offer must change
     none of it until payment is verified. */
  const unpaidBaseline = await unpaidCustomer("/api/usage");
  const baselineAllowance = unpaidBaseline.body.credits?.allowance || 0;
  const baselineAgents = unpaidBaseline.body.agents?.limit || 0;
  const unpaidRequest = await unpaidCustomer("/api/custom-requests", {
    method: "POST",
    body: JSON.stringify({
      kind: "subscription",
      product: "Website chatbot",
      title: "Unpaid agreement",
      email: unpaidEmail,
      requirements: "An agreement that will be accepted but deliberately left unpaid.",
    }),
  });
  const unpaidOfferResponse = await admin(`/api/admin/custom-requests/${unpaidRequest.body.request?.id}/offers`, {
    method: "POST",
    body: JSON.stringify({
      name: "Unpaid agreement",
      price: 200,
      billingPeriod: "monthly",
      credits: 50000,
      assistantLimit: 5,
      send: true,
    }),
  });
  await unpaidCustomer(
    `/api/custom-requests/${unpaidRequest.body.request?.id}/offers/${unpaidOfferResponse.body.offer?.id}/respond`,
    { method: "POST", body: JSON.stringify({ action: "accept" }) }
  );
  const unpaidState = await unpaidCustomer("/api/subscriptions");
  const unpaidUsage = await unpaidCustomer("/api/usage");
  check("an unpaid offer grants no paid plan", unpaidState.body.active !== true, `${unpaidState.body.status}`);
  check(
    "an unpaid offer grants no credits",
    (unpaidUsage.body.credits?.allowance || 0) === baselineAllowance,
    `${unpaidUsage.body.credits?.allowance} vs ${baselineAllowance}`
  );
  check(
    "an unpaid offer grants no agents",
    (unpaidUsage.body.agents?.limit || 0) === baselineAgents,
    `${unpaidUsage.body.agents?.limit} vs ${baselineAgents}`
  );
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
} finally {
  await stopServer();
}

console.log(failures === 0 ? "\nALL CRITICAL FIX CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
