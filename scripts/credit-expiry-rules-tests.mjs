/* The money rule for credits, on a real database.

   The owner's rule:
     1 a spent credit is never given back;
     2 purchased credits never expire and are never taken;
     3 only the unspent part of a plan/engagement grant is taken at its end;
     4 an operator's early end keeps the paid credits and stops the services;
     5 when two plans run together, ending one leaves the other untouched.

   Run: node scripts/credit-expiry-rules-tests.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-credit-rules-${Date.now()}`;
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "credit-rules-secret-0123456789";

import fs from "node:fs";

/* Load the server modules after the test database path is set: a static import
   would run first and open the default database. */
const { query, one, closeDb } = await import("../server/db.js");
const { runPlanExpirySweeps, endAgreement } = await import("../server/plan-expiry.js");
const { chargeAiUsage } = await import("../server/plans.js");

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

const schema = fs.readFileSync("server/schema.sql", "utf8");
for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
  await query(statement);
}

const makeUser = async (name, email) => {
  const row = await one(
    `insert into users (full_name, business_name, email, password_hash, email_verified_at, role)
     values ($1,$2,$3,'x',now(),'customer') returning *`,
    [name, `${name} Ltd`, email]
  );
  return row;
};

const makeSubscription = async (userId, planId, status, endAt, bonus = 0) => {
  await query(
    `insert into subscriptions
       (user_id, plan_id, status, ai_enabled, current_period_end, bonus_credits,
        credits_used, monthly_credits_used)
     values ($1,$2,$3,true,$4,$5,0,0)`,
    [userId, planId, status, endAt || new Date(Date.now() + 30 * 86400000).toISOString(), bonus]
  );
};

const makeOffer = async (userId, { name, credits, remaining, activatedAt, endsAt, status = "paid" }) => {
  const request = await one(
    `insert into custom_requests (user_id, kind, title, email, requirements, status)
     values ($1,'subscription',$2,'fixture@example.com','Rule test','approved') returning *`,
    [userId, name]
  );
  return one(
    `insert into custom_offers
       (request_id, name, price, currency, billing_period, credits, credits_granted,
        credits_remaining, activated_at, term_ends_at, responded_at, status)
     values ($1,$2,25,'USD','one-off',$3::integer,$3::numeric,$4::numeric,$5::timestamptz,$6::timestamptz,$5::timestamptz,$7)
     returning *`,
    [request.id, name, credits, remaining, activatedAt, endsAt, status]
  );
};

/* ---------- 1. a one-day engagement reaches its end, part spent ---------- */
{
  const user = await makeUser("Term End Customer", "term-end@example.com");
  await makeSubscription(user.id, "starter", "unpaid", null);
  const offer = await makeOffer(user.id, {
    name: "One Day Chatbot",
    credits: 1000,
    remaining: 1000,
    activatedAt: new Date(Date.now() - 2 * 86400000).toISOString(),
    endsAt: new Date(Date.now() - 3600000).toISOString(),
  });
  const { provisionOneOffEngagementPlan } = await import("../server/payments.js");
  await provisionOneOffEngagementPlan(
    user.id,
    offer,
    new Date(Date.now() - 3600000).toISOString()
  );
  await query(
    `update subscriptions set bonus_credits = 1500, credits_used = 0, monthly_credits_used = 0
      where user_id = $1`,
    [user.id]
  );
  await chargeAiUsage(user.id, 0.4); // 400 credits spent from the grant

  await runPlanExpirySweeps();

  const sub = await one("select * from subscriptions where user_id = $1", [user.id]);
  const after = await one("select * from custom_offers where id = $1", [offer.id]);
  check("the ended one-day engagement is closed", Boolean(after.ended_at) && after.ended_reason === "term");
  check("400 spent credits are kept as spent", Number(sub.credits_used) === 400, `${sub.credits_used}`);
  check(
    "only the 600 unspent grant credits are withdrawn",
    Number(after.granted_credits_expired_amount) === 600 && Number(after.credits_remaining) === 0,
    `${after.granted_credits_expired_amount}/${after.credits_remaining}`
  );
  check("the paid 500 purchased credits are untouched", Number(sub.bonus_credits) === 900, `${sub.bonus_credits}`);
  check(
    "the customer is left with the 500 purchased credits, not a refund",
    Number(sub.bonus_credits) - Number(sub.credits_used) === 500,
    `${Number(sub.bonus_credits) - Number(sub.credits_used)}`
  );
  check("the engagement services have stopped", sub.plan_id === "starter" && sub.status === "unpaid", `${sub.plan_id} ${sub.status}`);
}

/* ---------- 2. the same agreement ended early by the operator ---------- */
{
  const user = await makeUser("Early End Customer", "early-end@example.com");
  await makeSubscription(user.id, "starter", "unpaid", null);
  const offer = await makeOffer(user.id, {
    name: "Early End Plan",
    credits: 1000,
    remaining: 1000,
    activatedAt: new Date(Date.now() - 3600000).toISOString(),
    endsAt: new Date(Date.now() + 86400000).toISOString(),
  });
  const { provisionOneOffEngagementPlan } = await import("../server/payments.js");
  await provisionOneOffEngagementPlan(user.id, offer, offer.term_ends_at);
  await query(
    `update subscriptions set bonus_credits = 1500, credits_used = 0, monthly_credits_used = 0
      where user_id = $1`,
    [user.id]
  );
  await chargeAiUsage(user.id, 0.4); // 400 spent, 600 left

  await endAgreement(user.id, offer.id, { reason: "operator" });

  const sub = await one("select * from subscriptions where user_id = $1", [user.id]);
  const after = await one("select * from custom_offers where id = $1", [offer.id]);
  check("the operator's early end is recorded", Boolean(after.ended_at) && after.ended_reason === "operator");
  check("no credits are taken on an early operator end", Number(after.granted_credits_expired_amount ?? 0) === 0);
  check("the customer keeps the unspent grant", Number(after.credits_remaining) === 600, `${after.credits_remaining}`);
  check("the purchased balance is unchanged", Number(sub.bonus_credits) === 1500, `${sub.bonus_credits}`);
  check("the spent 400 is not returned", Number(sub.credits_used) === 400, `${sub.credits_used}`);
  check("the services stop", sub.plan_id === "starter" && sub.status === "unpaid", `${sub.plan_id} ${sub.status}`);
}

/* ---------- 3. a standard plan reaches its end ---------- */
{
  const user = await makeUser("Standard End Customer", "standard-end@example.com");
  await makeSubscription(
    user.id,
    "professional",
    "active",
    new Date(Date.now() - 3600000).toISOString(),
    500
  );
  await query(
    `update subscriptions set credits_used = 1000, monthly_credits_used = 1000 where user_id = $1`,
    [user.id]
  );

  await runPlanExpirySweeps();

  const sub = await one("select * from subscriptions where user_id = $1", [user.id]);
  check("the standard plan is expired at its due time", sub.status === "expired", sub.status);
  check("the spent monthly credits stay spent", Number(sub.credits_used) === 1000, `${sub.credits_used}`);
  check("the purchased 500 credits are untouched", Number(sub.bonus_credits) === 500, `${sub.bonus_credits}`);
  check("the plan pointer is kept for history", sub.plan_id === "professional", sub.plan_id);
}

/* ---------- 4. two plans run together and only one ends ---------- */
{
  const user = await makeUser("Concurrent Customer", "concurrent@example.com");
  const standardEnd = new Date(Date.now() + 20 * 86400000).toISOString();
  await makeSubscription(user.id, "professional", "active", standardEnd, 2200);
  /* Exhaust the plan's own monthly allowance, so the next use is paid from the
     oldest agreement grant. */
  await query(
    `update subscriptions
        set monthly_credits_used = (select credit_limit from plans where id = 'professional')
      where user_id = $1`,
    [user.id]
  );
  const ending = await makeOffer(user.id, {
    name: "Ending Add-On",
    credits: 1000,
    remaining: 1000,
    activatedAt: new Date(Date.now() - 2 * 86400000).toISOString(),
    endsAt: new Date(Date.now() - 3600000).toISOString(),
  });
  const other = await makeOffer(user.id, {
    name: "Running Add-On",
    credits: 700,
    remaining: 700,
    activatedAt: new Date(Date.now() - 86400000).toISOString(),
    endsAt: new Date(Date.now() + 7 * 86400000).toISOString(),
  });
  await chargeAiUsage(user.id, 0.4); // extra credits are spent from the oldest grant
  const afterSpend = await one("select credits_remaining from custom_offers where id = $1", [ending.id]);

  await runPlanExpirySweeps();

  const sub = await one("select * from subscriptions where user_id = $1", [user.id]);
  const ended = await one("select * from custom_offers where id = $1", [ending.id]);
  const kept = await one("select * from custom_offers where id = $1", [other.id]);
  check("the standard plan keeps running", sub.plan_id === "professional" && sub.status === "active", `${sub.plan_id} ${sub.status}`);
  check("its end date is unchanged", new Date(sub.current_period_end).toISOString() === standardEnd);
  check("the ended agreement is closed", Boolean(ended.ended_at));
  check(
    "only its 600 unspent credits are withdrawn",
    Number(ended.granted_credits_expired_amount) === 600,
    `before ${afterSpend.credits_remaining}, withdrawn ${ended.granted_credits_expired_amount}, left ${ended.credits_remaining}`
  );
  check("the other agreement is still live", kept.ended_at == null && new Date(kept.term_ends_at) > new Date());
  check("the other agreement's 700 credits are untouched", Number(kept.credits_remaining) === 700, `${kept.credits_remaining}`);
  check(
    "the spent 400 is still spent and 500 purchased + 700 other grant remain",
    Number(sub.credits_used) === 400 && Number(sub.bonus_credits) === 1600,
    `${sub.credits_used}/${sub.bonus_credits}`
  );
}

/* ---------- 5. the named production customer's paid engagement ---------- */
{
  const user = await makeUser("Chibueze Franklyn Okonkwo", "frankokonkwo449@gmail.com");
  await makeSubscription(user.id, "starter", "unpaid", null);
  const offer = await makeOffer(user.id, {
    name: "Website chatbot",
    credits: 1000,
    remaining: 1000,
    activatedAt: "2026-12-10T22:10:00.000Z",
    endsAt: "2026-12-11T22:10:00.000Z",
  });
  const { provisionOneOffEngagementPlan } = await import("../server/payments.js");
  await provisionOneOffEngagementPlan(user.id, offer, offer.term_ends_at);
  await query("update subscriptions set bonus_credits = 1000 where user_id = $1", [user.id]);

  /* The sweep calls this exact function when the due time arrives. Calling it
     here lets the test use the real future end time without moving the clock. */
  await endAgreement(user.id, offer.id, { reason: "term" });

  const sub = await one("select * from subscriptions where user_id = $1", [user.id]);
  const after = await one("select * from custom_offers where id = $1", [offer.id]);
  check("the named customer's agreement ends at its due time", Boolean(after.ended_at) && after.ended_reason === "term");
  check("all 1,000 unused granted credits are withdrawn", Number(after.granted_credits_expired_amount) === 1000, `${after.granted_credits_expired_amount}`);
  check("the customer's purchased balance is untouched", Number(sub.bonus_credits) === 0, `${sub.bonus_credits}`);
  check("the chatbot services stop", sub.plan_id === "starter" && sub.status === "unpaid", `${sub.plan_id} ${sub.status}`);
}

await closeDb();
console.log(`\n${failures === 0 ? "all credit expiry rule checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
