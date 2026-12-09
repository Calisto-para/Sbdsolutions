/* Historical custom-subscription recovery.

   The first repair required "no subscription row" for the account, but every
   registered customer already has one (registration creates an unpaid Starter
   row). This suite seeds the real shapes found in production, boots the real
   server so the boot-time repair runs, and checks the admin API and database.

   Cases:
     1 monthly paid offer, account has an unpaid Starter row (the production shape)
     2 annual offer left as 'accepted' with a paid payment
     3 one-day recurring offer (short term, still recurring)
     4 one-off engagement (must stay separate)
     5 unpaid offer (must grant nothing)
     6 already-applied custom plan (must not be granted twice)
     7 account already on another custom agreement (must be kept)
     8 active standard plan (must be kept)
     9 manually ended agreement (must not be re-opened)
    10 no subscription row at all (legacy)
    11 lapsed standard plan (normal expiry must still work)

   Run: node scripts/custom-subscription-repair-tests.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-custom-repair-${Date.now()}`;
process.env.PORT = process.env.PORT || "3155";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "custom-repair-test-secret-0123456789";
process.env.ADMIN_EMAIL = "custom-repair-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Custom Repair Operator";
process.env.ADMIN_EMAILS = "custom-repair-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
process.env.PAYMENT_BANK_NAME = "Test Bank";
process.env.PAYMENT_ACCOUNT_NAME = "SBD Solutions";
process.env.PAYMENT_ACCOUNT_NUMBER = "0123456789";
process.env.PAYMENT_INSTRUCTIONS = "Use your invoice reference.";

const { spawn } = await import("node:child_process");
const fs = (await import("node:fs")).default;

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const stamp = Date.now();
let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ids = {};
const emails = {};

async function seed() {
  const { query, one, closeDb } = await import("../server/db.js");
  const schema = fs.readFileSync("server/schema.sql", "utf8");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }

  const user = async (key, name) => {
    emails[key] = `custom-repair-${key}-${stamp}@example.com`;
    const row = await one(
      `insert into users (full_name, business_name, email, phone, country, password_hash, email_verified_at, role)
       values ($1, $2, $3, '+2348000000099', 'Nigeria', 'x', now(), 'customer')
       returning *`,
      [name, `${name} Ltd`, emails[key]]
    );
    ids[key] = row.id;
    return row;
  };

  const payment = async (userId, amount, status, kind = "custom", description = "Custom agreement", planId = "custom") => {
    return one(
      `insert into payments (user_id, plan_id, amount, currency, status, method, description, reference, kind)
       values ($1, $2, $3, 'USD', $4, 'transfer', $5, $6, $7)
       returning *`,
      [userId, planId, amount, status, description, `SBD-CR-${stamp}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`, kind]
    );
  };

  const request = async (userId, title) =>
    one(
      `insert into custom_requests (user_id, kind, product, title, email, requirements, status)
       values ($1, 'subscription', 'Website chatbot', $2, $3, 'Bespoke agreement', 'approved')
       returning *`,
      [userId, title, emails[Object.keys(ids).find((key) => ids[key] === userId)] || ""]
    );

  const offer = async (request, fields) => {
    const row = await one(
      `insert into custom_offers
         (request_id, name, description, price, currency, billing_period, credits, customer_limit,
          website_limit, assistant_limit, staff_allowance, included_features, status, payment_id,
          responded_at, zero_cost, term_days)
       values ($1,$2,$3,$4,'USD',$5,$6,$7,$8,$9,$10,$11,$12,$13, now(), false, $14)
       returning *`,
      [
        request.id, fields.name, `${fields.name} agreement`, fields.price, fields.billingPeriod,
        fields.credits, fields.customerLimit ?? 10, fields.websiteLimit ?? 1, fields.assistantLimit ?? 2,
        fields.staffAllowance ?? 3, fields.features ?? "Priority support, Dedicated onboarding",
        fields.status ?? "paid", fields.paymentId ?? null, fields.termDays ?? null,
      ]
    );
    return row;
  };

  const planFor = async (request, offer, { custom = false } = {}) => {
    const planId = `custom-${offer.id.replace(/-/g, "").slice(0, 12)}`;
    await query(
      `insert into plans (id, name, price, currency, assistant_limit, message_limit, token_limit,
                          credit_limit, features, sort_order, custom, billing_note, custom_request_id)
       values ($1,$2,$3,'USD',$4,$5,0,$6,$7::jsonb,100,$8,'by agreement',$9)`,
      [planId, offer.name, offer.price, offer.assistant_limit ?? 2, offer.customer_limit ?? 10,
       offer.credits, JSON.stringify(["Priority support"]), custom, request.id]
    );
    return planId;
  };

  const subscribe = async (userId, planId, status = "unpaid", end = null) =>
    query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
       values ($1,$2,$3,false,coalesce($4::timestamptz, now()))`,
      [userId, planId, status, end]
    );

  /* 1: monthly, unpaid Starter row present (the real production shape). */
  await user("monthly", "Monthly Customer");
  await subscribe(ids.monthly, "starter", "unpaid");
  {
    const pay = await payment(ids.monthly, 120, "paid");
    const req = await request(ids.monthly, "Monthly agreement");
    const off = await offer(req, { name: "Monthly Growth", price: 120, billingPeriod: "monthly", credits: 40000, features: "Priority support, 2 AI agents" });
    await planFor(req, off, { custom: false }); // legacy row without the custom flag
    await query("update custom_offers set payment_id = $2 where id = $1", [off.id, pay.id]);
    ids.monthlyRequest = req.id;
    ids.monthlyOffer = off.id;
    ids.monthlyPlan = `custom-${off.id.replace(/-/g, "").slice(0, 12)}`;
    await query("update subscriptions set bonus_credits = 500 where user_id = $1", [ids.monthly]);
  }

  /* 2: annual, offer still says accepted but the invoice is paid. */
  await user("annual", "Annual Customer");
  await subscribe(ids.annual, "starter", "unpaid");
  {
    const pay = await payment(ids.annual, 1200, "paid");
    const req = await request(ids.annual, "Annual agreement");
    const off = await offer(req, { name: "Annual Partner", price: 1200, billingPeriod: "annual", credits: 500000, status: "accepted" });
    await planFor(req, off, { custom: false });
    await query("update custom_offers set payment_id = $2 where id = $1", [off.id, pay.id]);
    ids.annualPlan = `custom-${off.id.replace(/-/g, "").slice(0, 12)}`;
  }

  /* 3: one-day recurring agreement (short term, still a subscription). */
  await user("oneday", "One Day Customer");
  await subscribe(ids.oneday, "starter", "unpaid");
  {
    const pay = await payment(ids.oneday, 5, "paid");
    const req = await request(ids.oneday, "One day agreement");
    const off = await offer(req, { name: "One Day Trial Plan", price: 5, billingPeriod: "monthly", credits: 500, termDays: 1 });
    await planFor(req, off, { custom: false });
    await query("update custom_offers set payment_id = $2 where id = $1", [off.id, pay.id]);
    ids.onedayPlan = `custom-${off.id.replace(/-/g, "").slice(0, 12)}`;
  }

  /* 4: one-off engagement. */
  await user("oneoff", "One Off Customer");
  await subscribe(ids.oneoff, "starter", "unpaid");
  {
    const pay = await payment(ids.oneoff, 300, "paid");
    const req = await request(ids.oneoff, "One off engagement");
    const off = await offer(req, { name: "Launch Engagement", price: 300, billingPeriod: "one-off", credits: 2000, termDays: 1 });
    await planFor(req, off);
    await query("update custom_offers set payment_id = $2 where id = $1", [off.id, pay.id]);
    ids.oneoffRequest = req.id;
    ids.oneoffOffer = off.id;
  }

  /* 5: unpaid offer. */
  await user("unpaid", "Unpaid Customer");
  await subscribe(ids.unpaid, "starter", "unpaid");
  {
    const pay = await payment(ids.unpaid, 90, "pending");
    const req = await request(ids.unpaid, "Unpaid agreement");
    const off = await offer(req, { name: "Unpaid Plan", price: 90, billingPeriod: "monthly", credits: 9000, status: "accepted" });
    await planFor(req, off, { custom: false });
    await query("update custom_offers set payment_id = $2 where id = $1", [off.id, pay.id]);
  }

  /* 6: already applied in the normal way (must not be extended again). */
  await user("applied", "Applied Customer");
  {
    const pay = await payment(ids.applied, 80, "paid");
    const req = await request(ids.applied, "Applied agreement");
    const off = await offer(req, { name: "Applied Plan", price: 80, billingPeriod: "monthly", credits: 8000 });
    const planId = await planFor(req, off);
    await query("update custom_offers set payment_id = $2 where id = $1", [off.id, pay.id]);
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end, custom_offer_id)
       values ($1,$2,'active',true,'2030-01-01T00:00:00Z',$3)`,
      [ids.applied, planId, off.id]
    );
    ids.appliedPlan = planId;
    ids.appliedOffer = off.id;
    ids.appliedEnd = "2030-01-01T00:00:00+00:00";
  }

  /* 7: account already carries a different custom agreement. */
  await user("othercustom", "Other Custom Customer");
  {
    const firstPay = await payment(ids.othercustom, 70, "paid");
    const firstReq = await request(ids.othercustom, "Old agreement");
    const firstOffer = await offer(firstReq, { name: "Old Custom Plan", price: 70, billingPeriod: "monthly", credits: 7000 });
    const firstPlan = await planFor(firstReq, firstOffer);
    await query("update custom_offers set payment_id = $2 where id = $1", [firstOffer.id, firstPay.id]);
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end, custom_offer_id)
       values ($1,$2,'active',true,'2030-01-01T00:00:00Z',$3)`,
      [ids.othercustom, firstPlan, firstOffer.id]
    );
    ids.othercustomPlan = firstPlan;

    /* A second paid agreement that was never applied. */
    const secondPay = await payment(ids.othercustom, 95, "paid");
    const secondReq = await request(ids.othercustom, "New agreement");
    const secondOffer = await offer(secondReq, { name: "New Custom Plan", price: 95, billingPeriod: "monthly", credits: 9500 });
    await planFor(secondReq, secondOffer);
    await query("update custom_offers set payment_id = $2 where id = $1", [secondOffer.id, secondPay.id]);
  }

  /* 8: an active standard plan that must be preserved. */
  await user("standard", "Standard Customer");
  {
    await payment(ids.standard, 65, "paid", "plan", "Business plan", "business");
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
       values ($1,'business','active',true,'2030-01-01T00:00:00Z')`,
      [ids.standard]
    );
    const req = await request(ids.standard, "Standard add-on");
    const off = await offer(req, { name: "Add-on Custom Plan", price: 40, billingPeriod: "monthly", credits: 4000 });
    await planFor(req, off);
  }

  /* 9: an agreement the operator already ended. */
  await user("ended", "Ended Customer");
  await subscribe(ids.ended, "starter", "unpaid");
  {
    const pay = await payment(ids.ended, 60, "paid");
    const req = await request(ids.ended, "Ended agreement");
    const off = await offer(req, { name: "Ended Custom Plan", price: 60, billingPeriod: "monthly", credits: 6000 });
    await planFor(req, off);
    await query("update custom_offers set payment_id = $2, ended_at = now() where id = $1", [off.id, pay.id]);
  }

  /* 10: no subscription row at all (legacy account). */
  await user("norow", "No Row Customer");
  {
    const pay = await payment(ids.norow, 55, "paid");
    const req = await request(ids.norow, "No row agreement");
    const off = await offer(req, { name: "No Row Custom Plan", price: 55, billingPeriod: "monthly", credits: 5500 });
    await planFor(req, off, { custom: false });
    await query("update custom_offers set payment_id = $2 where id = $1", [off.id, pay.id]);
    ids.norowPlan = `custom-${off.id.replace(/-/g, "").slice(0, 12)}`;
  }

  /* 11: lapsed standard plan — normal expiry must still apply. */
  await user("lapsed", "Lapsed Customer");
  {
    await payment(ids.lapsed, 35, "paid", "plan", "Professional plan", "professional");
    await query("update payments set verified_at = now() - interval '40 days' where user_id = $1", [ids.lapsed]);
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, period_start_at, current_period_end)
       values ($1,'professional','active',true, now() - interval '40 days', now() - interval '10 days')`,
      [ids.lapsed]
    );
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
  return client;
}

async function startServer() {
  child = spawn("node", ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
  child.stdout.on("data", (chunk) => {
    const text = String(chunk);
    if (text.includes("[repair]") || text.includes("[plans]")) process.stdout.write(`[server] ${text}`);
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

const rowFor = (list, userId) => (list || []).find((row) => row.userId === userId);

try {
  await seed();

  /* ---------- first boot: the repair runs against the seeded database ---------- */
  await startServer();
  const admin = session();
  const login = await admin("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  check("operator signs in", login.status === 200, `${login.status}`);

  const list = await admin("/api/admin/subscriptions");
  check("admin subscription list responds", list.status === 200, `${list.status} ${list.body.error || ""}`);
  const rows = list.body.subscriptions || [];

  const monthly = rowFor(rows, ids.monthly);
  check("missing monthly custom agreement now appears in Admin → Subscriptions", Boolean(monthly), monthly ? monthly.planName : "missing");
  check("customer name is correct", monthly?.customer?.name === "Monthly Customer", monthly?.customer?.name);
  check("customer email is correct", monthly?.customer?.email === emails.monthly, monthly?.customer?.email);
  check("custom plan name is shown", monthly?.planName === "Monthly Growth", monthly?.planName);
  check("agreed price is shown", monthly?.price === 120, `${monthly?.price}`);
  check("credit allowance is shown", monthly?.creditLimit === 40000, `${monthly?.creditLimit}`);
  check("billing period is shown", monthly?.customOffer?.billingPeriod === "monthly", `${monthly?.customOffer?.billingPeriod}`);
  check("allowances are shown", monthly?.customOffer?.credits === 40000 && monthly?.customPlan === true, JSON.stringify({ credits: monthly?.customOffer?.credits, custom: monthly?.customPlan }));
  check("plan is active, not auto-expired", monthly?.status === "active", `${monthly?.status}`);
  check("AI access is enabled for the recovered plan", monthly?.aiAccess === true, `${monthly?.accessReason}`);

  const annual = rowFor(rows, ids.annual);
  check("annual agreement left as 'accepted' is recovered", annual?.planName === "Annual Partner" && annual?.status === "active", `${annual?.planName} ${annual?.status}`);
  check("annual credit allowance is correct", annual?.creditLimit === 500000, `${annual?.creditLimit}`);

  const oneday = rowFor(rows, ids.oneday);
  check("one-day recurring agreement is recovered", oneday?.planName === "One Day Trial Plan", oneday?.planName);
  check("one-day custom plan is not auto-expired", oneday?.status === "active", `${oneday?.status}`);

  const oneoff = rowFor(rows, ids.oneoff);
  check("one-off engagement stays on its own carrier plan", oneoff?.oneOffCarrier === true, `${oneoff?.planName} ${oneoff?.oneOffCarrier}`);
  check("one-off agreement is not turned into a monthly custom plan", oneoff?.customOffer?.billingPeriod !== "monthly" && oneoff?.customOffer?.billingPeriod !== "annual", `${oneoff?.customOffer?.billingPeriod}`);

  const unpaid = rowFor(rows, ids.unpaid);
  check("unpaid offer receives no custom subscription", unpaid?.customPlan !== true && !String(unpaid?.planName).includes("Unpaid Plan"), `${unpaid?.planName}`);

  const applied = rowFor(rows, ids.applied);
  check("already-applied custom plan is preserved", applied?.planId === ids.appliedPlan && applied?.status === "active", `${applied?.planId} ${applied?.status}`);
  check("already-applied period end is unchanged", new Date(applied?.currentPeriodEnd).toISOString().startsWith("2030-01-01"), `${applied?.currentPeriodEnd}`);

  const othercustom = rowFor(rows, ids.othercustom);
  check("an existing different custom agreement is not overwritten", othercustom?.planId === ids.othercustomPlan, `${othercustom?.planId}`);

  const standard = rowFor(rows, ids.standard);
  check("an active standard plan is preserved", standard?.planId === "business" && standard?.status === "active", `${standard?.planId} ${standard?.status}`);

  const ended = rowFor(rows, ids.ended);
  check("an agreement an operator ended is not re-opened", ended?.customPlan !== true && !String(ended?.planName).includes("Ended Custom Plan"), `${ended?.planName}`);

  const norow = rowFor(rows, ids.norow);
  check("an account with no subscription row is recovered", norow?.planName === "No Row Custom Plan" && norow?.status === "active", `${norow?.planName} ${norow?.status}`);

  const lapsed = rowFor(rows, ids.lapsed);
  check("a lapsed standard plan still expires normally", lapsed?.status === "expired", `${lapsed?.status}`);

  /* Search and status filters. */
  const search = await admin(`/api/admin/subscriptions?q=${encodeURIComponent(emails.monthly)}`);
  check("search finds the recovered customer", (search.body.subscriptions || []).some((row) => row.userId === ids.monthly), `${search.status}`);

  const activeFilter = await admin("/api/admin/subscriptions?status=active");
  check("active filter includes the recovered customer", (activeFilter.body.subscriptions || []).some((row) => row.userId === ids.monthly));
  check("active filter excludes the lapsed standard plan", !(activeFilter.body.subscriptions || []).some((row) => row.userId === ids.lapsed));

  const expiredFilter = await admin("/api/admin/subscriptions?status=expired");
  check("expired filter includes the lapsed standard plan", (expiredFilter.body.subscriptions || []).some((row) => row.userId === ids.lapsed));

  /* Manual expiry and reactivation through the real admin API. */
  const expireAddress = await admin(`/api/admin/subscriptions/${ids.monthly}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired" }),
  });
  check("expiring a custom plan without an agreement id is refused", expireAddress.status === 400 && expireAddress.body.code === "AGREEMENT_REQUIRED", `${expireAddress.status} ${expireAddress.body.code || ""}`);
  const expire = await admin(`/api/admin/subscriptions/${ids.monthly}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired", agreementId: ids.monthlyOffer }),
  });
  check("admin manually expires the recovered subscription", expire.status === 200, `${expire.status} ${expire.body.error || ""}`);

  const afterExpire = rowFor((await admin("/api/admin/subscriptions")).body.subscriptions, ids.monthly);
  check("manually expired custom subscription has no paid access", afterExpire?.planId === "starter" && ["unpaid", "expired"].includes(afterExpire?.status), `${afterExpire?.planId} ${afterExpire?.status}`);
  check("manual expiry withdraws AI access", afterExpire?.aiAccess === false, `${afterExpire?.accessReason}`);

  const reactivate = await admin(`/api/admin/subscriptions/${ids.monthly}`, {
    method: "PATCH",
    body: JSON.stringify({
      status: "active",
      agreementId: ids.monthlyOffer,
      reason: "Customer agreement renewed outside the platform",
    }),
  });
  check("admin reactivates the recovered subscription", reactivate.status === 200, `${reactivate.status} ${reactivate.body.error || ""}`);

  const afterActive = rowFor((await admin("/api/admin/subscriptions")).body.subscriptions, ids.monthly);
  check("reactivated custom subscription is active", afterActive?.status === "active", `${afterActive?.status}`);
  check("reactivation restores AI access", afterActive?.aiAccess === true, `${afterActive?.accessReason}`);
  const reactivatedEnd = afterActive?.currentPeriodEnd;
  const reactivatedPlan = afterActive?.planId;

  await stopServer();

  /* ---------- database checks after the first boot ---------- */
  {
    const { query, closeDb } = await import("../server/db.js");
    const countSubs = async (userId) =>
      Number((await query("select count(*)::int as n from subscriptions where user_id = $1", [userId]))[0].n);
    check("the recovered customer has exactly one subscription row", (await countSubs(ids.monthly)) === 1);
    check("the legacy account got exactly one subscription row", (await countSubs(ids.norow)) === 1);

    const monthlySub = (await query("select * from subscriptions where user_id = $1", [ids.monthly]))[0];
    check("recovered row points at the custom plan", monthlySub.plan_id === ids.monthlyPlan, monthlySub.plan_id);
    check("recovered row stores the offer marker", monthlySub.custom_offer_id === ids.monthlyOffer, `${monthlySub.custom_offer_id}`);
    check("independently purchased credits are preserved", Number(monthlySub.bonus_credits) === 500, `${monthlySub.bonus_credits}`);
    check("the custom plan row is marked custom for legacy data", Boolean((await query("select custom from plans where id = $1", [ids.monthlyPlan]))[0].custom));
    check("no duplicate custom plan rows were created", Number((await query("select count(*)::int as n from plans where id like 'custom-%' and custom_request_id = $1", [ids.monthlyRequest]))[0].n) === 1);

    const oneoffSub = (await query("select * from subscriptions where user_id = $1", [ids.oneoff]))[0];
    const oneoffPlan = (await query("select one_off_carrier from plans where id = $1", [oneoffSub.plan_id]))[0];
    check("one-off payment stays on a one-off carrier plan", Boolean(oneoffPlan?.one_off_carrier), oneoffSub.plan_id);

    const endedSub = (await query("select * from subscriptions where user_id = $1", [ids.ended]))[0];
    check("ended agreement was not provisioned", endedSub.plan_id === "starter", endedSub.plan_id);

    const lapsedSub = (await query("select status from subscriptions where user_id = $1", [ids.lapsed]))[0];
    check("lapsed standard plan is expired in storage", lapsedSub.status === "expired", lapsedSub.status);

    const marker = (await query("select key, repaired from data_repairs where key = $1", ["missing-custom-plan-subscriptions:v2"]))[0];
    check("the repair records its count on the new marker", Boolean(marker), JSON.stringify(marker));
    check("the repair recovered the four new agreements", Number(marker?.repaired) >= 4, `${marker?.repaired}`);

    await closeDb();
  }

  /* ---------- second boot: idempotent, marker does not block a later repair ---------- */
  await startServer();
  const admin2 = session();
  await admin2("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  const list2 = (await admin2("/api/admin/subscriptions")).body.subscriptions || [];
  const monthly2 = rowFor(list2, ids.monthly);
  check("recovered customer still appears after a restart", Boolean(monthly2), monthly2?.planName);
  check("second boot does not change the custom plan", monthly2?.planId === reactivatedPlan, `${monthly2?.planId}`);
  check("second boot does not extend the paid period", new Date(monthly2?.currentPeriodEnd).getTime() === new Date(reactivatedEnd).getTime(), `${monthly2?.currentPeriodEnd} vs ${reactivatedEnd}`);
  check("second boot keeps the one-off agreement separate", rowFor(list2, ids.oneoff)?.customPlan !== true);

  await stopServer();

  {
    const { query, closeDb } = await import("../server/db.js");
    const count = async (userId) =>
      Number((await query("select count(*)::int as n from subscriptions where user_id = $1", [userId]))[0].n);
    check("restart created no duplicate subscription rows", (await count(ids.monthly)) === 1 && (await count(ids.norow)) === 1);
    check(
      "restart created no duplicate custom plans",
      Number((await query("select count(*)::int as n from plans where id = $1", [ids.monthlyPlan]))[0].n) === 1
    );
    const monthlySub = (await query("select bonus_credits from subscriptions where user_id = $1", [ids.monthly]))[0];
    check("purchased credits survived restart and repairs", Number(monthlySub.bonus_credits) === 500, `${monthlySub.bonus_credits}`);
    await closeDb();
  }
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
  await stopServer();
}

console.log(failures === 0 ? "\nALL CUSTOM SUBSCRIPTION REPAIR CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
