/* Repair of rows the old code left wrong.

   Seeds the exact shapes production has today and proves the boot repair and
   the one-account re-sync fix them, and only them:

     A an active paid Starter row created by the old table default (no payment)
       is returned to unpaid, and its purchased credits are kept;
     B a custom recurring agreement whose agreed end has passed is ended, with
       its AI and seats withdrawn;
     C a standard plan with a verified payment is untouched;
     D an account an operator activated with a stated reason is untouched;
     E an administrator account is untouched;
     F a standard plan with a verified payment but a passed period is marked
       expired and keeps its plan id;
     G the re-sync reports before it changes (dry run);
     H a second run changes nothing.

   Run: node scripts/legacy-plan-repair-tests.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-legacy-repair-${Date.now()}`;
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "legacy-repair-secret-0123456789";

const fs = (await import("node:fs")).default;

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const planIdFor = (id) => `custom-${String(id).replace(/-/g, "").slice(0, 12)}`;
const ids = {};

try {
  const { query, one, closeDb } = await import("../server/db.js");
  const schema = fs.readFileSync("server/schema.sql", "utf8");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }

  const user = async (key, name, role = "customer") => {
    const row = await one(
      `insert into users (full_name, business_name, email, password_hash, email_verified_at, role)
       values ($1,$2,$3,'x',now(),$4) returning *`,
      [name, `${name} Ltd`, `legacy-${key}@example.com`, role]
    );
    ids[key] = row.id;
    return row;
  };

  const pay = async (userId, planId, amount) =>
    one(
      `insert into payments (user_id, plan_id, amount, currency, status, method, description, reference, kind, verified_at)
       values ($1,$2,$3,'USD','paid','transfer','Paid plan',$4,'plan',now()) returning *`,
      [userId, planId, amount, `SBD-LEG-${Math.random().toString(36).slice(2, 10).toUpperCase()}`]
    );

  /* A: exactly what the old default produced. */
  await user("freeDefault", "Free Default");
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, bonus_credits, current_period_end)
     values ($1, 'starter', 'active', true, 250, now() + interval '30 days')`,
    [ids.freeDefault]
  );

  /* B: a custom agreement whose agreed end has passed. */
  await user("custom", "Lapsed Custom");
  {
    const req = await one(
      `insert into custom_requests (user_id, kind, title, email, requirements, status)
       values ($1,'subscription','Legacy agreement','x@example.com','Agreement','approved') returning *`,
      [ids.custom]
    );
    const offer = await one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, credits, credits_granted,
          credits_remaining, customer_limit, website_limit, assistant_limit, staff_allowance,
          status, responded_at, activated_at, term_days, term_ends_at)
       values ($1,'Legacy Monthly',50,'USD','monthly',2000,2000,2000,10,1,4,6,'paid',now(),
               now() - interval '32 days',30, now() - interval '2 days') returning *`,
      [req.id]
    );
    const planId = planIdFor(offer.id);
    await query(
      `insert into plans (id, name, price, currency, assistant_limit, message_limit, token_limit,
                          credit_limit, features, sort_order, custom, billing_note,
                          custom_request_id, staff_limit)
       values ($1,'Legacy Monthly',50,'USD',4,10,0,2000,'[]'::jsonb,100,true,'by agreement',$2,6)`,
      [planId, req.id]
    );
    ids.customOffer = offer.id;
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end, custom_offer_id)
       values ($1,$2,'active',true, now() - interval '2 days', $3)`,
      [ids.custom, planId, offer.id]
    );
  }

  /* C: a real paid standard plan. */
  await user("paid", "Paid Customer");
  await pay(ids.paid, "professional", 35);
  const paidBefore = await one(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
     values ($1,'professional','active',true, now() + interval '18 days') returning *`,
    [ids.paid]
  );

  /* D: an operator activation with a stated reason. */
  await user("granted", "Operator Granted");
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
     values ($1,'business','active',true, now() + interval '20 days')`,
    [ids.granted]
  );
  await query(
    `insert into audit_log (actor_id, action, target, meta)
     values ($1,'subscription.update',$2,'{"status":"active","reason":"Complimentary month agreed with the customer"}'::jsonb)`,
    [ids.paid, ids.granted]
  );

  /* E: an administrator account. */
  await user("operator", "Operator", "admin");
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
     values ($1,'starter','active',true, now() + interval '30 days')`,
    [ids.operator]
  );

  /* F: a paid plan whose period has passed. */
  await user("lapsed", "Lapsed Paid");
  await pay(ids.lapsed, "business", 65);
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
     values ($1,'business','active',true, now() - interval '3 days')`,
    [ids.lapsed]
  );

  const plans = await import("../server/plans.js");
  const { repairLegacyPlanAccess, resyncAccountPlans } = await import("../server/plan-repair.js");

  /* ---------- G: the one-account tool reports first ---------- */
  const dry = await resyncAccountPlans({ email: "legacy-freeDefault@example.com", dryRun: true });
  const freeBefore = await one("select * from subscriptions where user_id = $1", [ids.freeDefault]);
  check("the dry run reports the free-default row", dry.ok && dry.actions.some((item) => item.action === "clear-unpaid-plan"), JSON.stringify(dry.actions));
  check("the dry run changes nothing", freeBefore?.status === "active", freeBefore?.status);

  /* ---------- the one-account tool applies only that account ---------- */
  const applied = await resyncAccountPlans({ email: "legacy-freeDefault@example.com", dryRun: false });
  const freeAfter = await one("select * from subscriptions where user_id = $1", [ids.freeDefault]);
  check("applying the re-sync clears the free-default row", applied.ok && freeAfter?.status === "unpaid", `${applied.message} ${freeAfter?.status}`);
  check("the re-sync withdraws AI", freeAfter?.ai_enabled === false);
  check("the re-sync keeps purchased credits", Number(freeAfter?.bonus_credits) === 250, `${freeAfter?.bonus_credits}`);
  check("the re-sync leaves the paid account alone", (await one("select status from subscriptions where user_id = $1", [ids.paid]))?.status === "active");

  /* ---------- the boot repair ---------- */
  const repair = await repairLegacyPlanAccess();

  const customOffer = await one("select * from custom_offers where id = $1", [ids.customOffer]);
  const customSub = await one("select * from subscriptions where user_id = $1", [ids.custom]);
  check("the boot repair ends the passing custom agreement", Boolean(customOffer?.ended_at), customOffer?.ended_at);
  check("the custom account loses its paid period", (await plans.subscriptionIsPaid(customSub)) === false, `${customSub?.status}`);
  check("the custom account loses AI with it", customSub?.ai_enabled === false);
  const customSeats = await plans.agentUsage(ids.custom);
  check("the custom account loses its agent seats", customSeats.limit === 0, `${customSeats.limit}`);

  const paidAfter = await one("select * from subscriptions where user_id = $1", [ids.paid]);
  check("the verified paid plan is untouched", paidAfter?.status === "active" && paidAfter?.ai_enabled === true, `${paidAfter?.status}`);
  check(
    "the verified paid period is unchanged",
    new Date(paidAfter?.current_period_end).getTime() === new Date(paidBefore?.current_period_end).getTime(),
    paidAfter?.current_period_end
  );

  const grantedAfter = await one("select * from subscriptions where user_id = $1", [ids.granted]);
  check("an operator activation with a reason is untouched", grantedAfter?.status === "active", `${grantedAfter?.status}`);

  const operatorAfter = await one("select * from subscriptions where user_id = $1", [ids.operator]);
  check("an administrator account is untouched", operatorAfter?.status === "active", `${operatorAfter?.status}`);

  const lapsedAfter = await one("select * from subscriptions where user_id = $1", [ids.lapsed]);
  check("a paid plan past its period is marked expired", lapsedAfter?.status === "expired", `${lapsedAfter?.status}`);
  check("the expired paid plan keeps its plan id for renewal", lapsedAfter?.plan_id === "business", `${lapsedAfter?.plan_id}`);

  /* ---------- H: a second run changes nothing ---------- */
  const again = await repairLegacyPlanAccess();
  check("a repeated boot repair clears nothing", again.cleared === 0, `${again.cleared}`);
  const customAgain = await one("select ended_at from custom_offers where id = $1", [ids.customOffer]);
  check("a repeated boot repair does not re-end the agreement", Boolean(customAgain?.ended_at));

  await closeDb();
} catch (error) {
  console.error(error);
  failures += 1;
}

console.log(`\n${failures === 0 ? "all legacy repair checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
