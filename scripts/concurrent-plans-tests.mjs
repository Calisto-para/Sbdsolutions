/* A standard plan and custom agreements run at the same time, each on its own
   dates, credits and services.

   What this proves, against the real database and a real server process:
     1. A paid standard plan and a live one-off agreement both grant access.
        The standard plan keeps its plan, period and seats.
     2. The agreement ends at its own end date. Only its grant is withdrawn and
        only its services stop. The standard plan is still active.
     3. The other order: the standard plan lapses first, the live agreement
        keeps access, then it too ends and nothing is left.
     4. Two agreements with different end dates end one at a time.
     5. A standard renewal while an agreement is live does not move, shorten or
        recharge the agreement, and the renewal survives the agreement's end.
     6. The running server's timer applies an agreement end by itself while the
        standard plan stays active, and health reports the new engine.

   Run: node scripts/concurrent-plans-tests.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-concurrent-plans-${Date.now()}`;
process.env.PORT = process.env.PORT || "3166";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "concurrent-plans-secret-0123456789";
process.env.ADMIN_EMAIL = "concurrent-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Concurrent Operator";
process.env.ADMIN_EMAILS = "concurrent-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
process.env.PLAN_EXPIRY_INTERVAL_MS = "300";

const { spawn } = await import("node:child_process");
const fs = (await import("node:fs")).default;

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const planIdFor = (id) => `custom-${String(id).replace(/-/g, "").slice(0, 12)}`;
const ids = {};

const applySchema = async (query) => {
  const schema = fs.readFileSync("server/schema.sql", "utf8");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }
};

async function seed(query, one) {
  await applySchema(query);

  const user = async (key, name) => {
    const row = await one(
      `insert into users (full_name, business_name, email, password_hash, email_verified_at, role)
       values ($1,$2,$3,'x',now(),'customer') returning *`,
      [name, `${name} Ltd`, `concurrent-${key}@example.com`]
    );
    ids[key] = row.id;
    return row;
  };

  const standardPlan = async (key, planId, days, bonus = 0) => {
    await user(key, `${key} Customer`);
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end,
                                  period_start_at, bonus_credits)
       values ($1,$2,'active',true, now() + ($3 || ' days')::interval, now(), $4)`,
      [ids[key], planId, String(days), bonus]
    );
    /* A real standard plan has a verified payment behind it, so the boot-time
       repair must never clear it. */
    await query(
      `insert into payments (user_id, plan_id, amount, currency, status, method, kind, reference, verified_at)
       values ($1,$2,10,'USD','paid','card','plan',$3, now())`,
      [ids[key], planId, `standard-${key}`]
    );
  };

  const request = async (userId, title) =>
    one(
      `insert into custom_requests (user_id, kind, title, email, requirements, status)
       values ($1,'subscription',$2,'x@example.com','Agreement','approved') returning *`,
      [userId, title]
    );

  /* Seed one live agreement exactly as provisioning writes it: its own plan
     row, its own term, and (when it runs beside a standard plan) its own grant
     in the extra-credit bucket. */
  const agreement = async (userId, req, fields) => {
    const termEnd = new Date(Date.now() + fields.days * 24 * 60 * 60 * 1000).toISOString();
    const offer = await one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, credits, credits_granted,
          credits_remaining, customer_limit, website_limit, assistant_limit, staff_allowance,
          included_features, status, responded_at, activated_at, term_days, term_ends_at)
       values ($1,$2,100,'USD',$3,$4::integer,$4::numeric,$4::numeric,50,5,$5,$6,$7,'paid',now(),now(),$8,$9)
       returning *`,
      [
        req.id,
        fields.name,
        fields.billing || "one-off",
        fields.credits || 0,
        fields.agents || 0,
        fields.staff || 0,
        fields.features || "Dedicated onboarding",
        fields.days,
        termEnd,
      ]
    );
    const planId = planIdFor(offer.id);
    await query(
      `insert into plans (id, name, price, currency, assistant_limit, message_limit, token_limit,
                          credit_limit, features, sort_order, custom, billing_note,
                          custom_request_id, staff_limit, one_off_carrier)
       values ($1,$2,100,'USD',$3,50,0,0,$5::jsonb,100,true,'by agreement',$4,$6,$7)`,
      [
        planId,
        fields.name,
        fields.agents || 0,
        req.id,
        JSON.stringify([fields.features || "Dedicated onboarding"]),
        fields.staff || 0,
        fields.billing === "one-off",
      ]
    );
    if (fields.credits > 0) {
      await query(
        `update subscriptions
            set bonus_credits = coalesce(bonus_credits, 0) + $2::numeric,
                custom_offer_id = $3, updated_at = now()
          where user_id = $1`,
        [userId, fields.credits, offer.id]
      );
    }
    return { offer, planId, termEnd };
  };

  /* A. standard + one-off, the agreement ends first. */
  await standardPlan("together", "professional", 20, 300);
  {
    const req = await request(ids.together, "Together one-off");
    const a = await agreement(ids.together, req, {
      name: "Launch one-off",
      billing: "one-off",
      credits: 1000,
      agents: 2,
      staff: 2,
      days: 5,
    });
    ids.togetherOffer = a.offer.id;
    ids.togetherEnd = a.termEnd;
  }

  /* B. standard + recurring agreement; the standard lapses first. */
  await standardPlan("reverse", "business", 3);
  {
    const req = await request(ids.reverse, "Reverse recurring");
    const a = await agreement(ids.reverse, req, {
      name: "Reverse retainer",
      billing: "monthly",
      credits: 4000,
      agents: 4,
      staff: 3,
      days: 30,
    });
    ids.reverseOffer = a.offer.id;
  }

  /* C. standard + two agreements with different end dates. */
  await standardPlan("twoDates", "professional", 25);
  {
    const req = await request(ids.twoDates, "Two dates");
    const soon = await agreement(ids.twoDates, req, {
      name: "Soon agreement",
      billing: "monthly",
      credits: 500,
      agents: 1,
      staff: 1,
      days: 2,
    });
    const later = await agreement(ids.twoDates, req, {
      name: "Later agreement",
      billing: "monthly",
      credits: 700,
      agents: 2,
      staff: 2,
      days: 40,
    });
    ids.soonOffer = soon.offer.id;
    ids.laterOffer = later.offer.id;
    ids.laterEnd = later.termEnd;
  }

  /* D. standard renewal while an agreement is live. */
  await standardPlan("renewal", "starter", 10);
  {
    const req = await request(ids.renewal, "Renewal with agreement");
    const a = await agreement(ids.renewal, req, {
      name: "Renewal agreement",
      billing: "monthly",
      credits: 600,
      agents: 2,
      staff: 2,
      days: 4,
    });
    ids.renewalOffer = a.offer.id;
    ids.renewalEnd = a.termEnd;
  }

  /* F. a carrier row whose date is not the true latest live engagement end. */
  await user("carrier", "Carrier Customer");
  {
    const req = await request(ids.carrier, "Two engagements");
    const first = await one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, credits, credits_granted,
          credits_remaining, status, responded_at, activated_at, term_days, term_ends_at)
       values ($1,'First engagement',100,'USD','one-off',0,0,0,'paid',now(),now(),10, now() + interval '10 days')
       returning *`,
      [req.id]
    );
    const second = await one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, credits, credits_granted,
          credits_remaining, status, responded_at, activated_at, term_days, term_ends_at)
       values ($1,'Second engagement',100,'USD','one-off',0,0,0,'paid',now(),now(),20, now() + interval '20 days')
       returning *`,
      [req.id]
    );
    const planId = planIdFor(second.id);
    await query(
      `insert into plans (id, name, price, currency, assistant_limit, message_limit, token_limit,
                          credit_limit, features, sort_order, custom, billing_note,
                          custom_request_id, staff_limit, one_off_carrier)
       values ($1,'Second engagement',100,'USD',0,50,0,0,'[]'::jsonb,100,true,'by agreement',$2,0,true)`,
      [planId, req.id]
    );
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
       values ($1,$2,'active',true, now() + interval '30 days')`,
      [ids.carrier, planId]
    );
    ids.carrierEnd = second.term_ends_at;
  }

  /* E. the live timer proof: an agreement that ends in a few seconds while a
     standard plan runs beside it. */
  await standardPlan("timer", "professional", 30);
  {
    const req = await request(ids.timer, "Timer agreement");
    const offer = await one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, credits, credits_granted,
          credits_remaining, customer_limit, website_limit, assistant_limit, staff_allowance,
          included_features, status, responded_at, activated_at, term_days, term_ends_at)
       values ($1,'Timer agreement',100,'USD','one-off',250,250,250,50,5,2,2,
               'Priority support','paid',now(),now(),1, now() + interval '3 seconds')
       returning *`,
      [req.id]
    );
    const planId = planIdFor(offer.id);
    await query(
      `insert into plans (id, name, price, currency, assistant_limit, message_limit, token_limit,
                          credit_limit, features, sort_order, custom, billing_note,
                          custom_request_id, staff_limit, one_off_carrier)
       values ($1,'Timer agreement',100,'USD',2,50,0,0,'[]'::jsonb,100,true,'by agreement',$2,2,true)`,
      [planId, req.id]
    );
    await query(
      `update subscriptions set bonus_credits = coalesce(bonus_credits, 0) + 250 where user_id = $1`,
      [ids.timer]
    );
    ids.timerOffer = offer.id;
  }
}

let child = null;
async function startServer() {
  child = spawn(process.execPath, ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (data) => { log += String(data); });
  child.stderr.on("data", (data) => { log += String(data); });
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${process.env.PORT}/api/health`);
      if (response.ok) return { log, health: await response.json() };
    } catch {
      /* not listening yet */
    }
    await sleep(300);
  }
  throw new Error(`server did not start:\n${log}`);
}
async function stopServer() {
  if (!child) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    child.once("exit", resolve);
    setTimeout(resolve, 5000);
  });
  child = null;
  await sleep(300);
}

try {
  let { query, one, closeDb } = await import("../server/db.js");
  await seed(query, one);

  const plans = await import("../server/plans.js");
  const expiry = await import("../server/plan-expiry.js");

  /* ---------- 1. both run at the same time ---------- */
  {
    const sub = await one("select * from subscriptions where user_id = $1", [ids.together]);
    check("the standard plan is still the row's plan", sub.plan_id === "professional", sub.plan_id);
    check("the standard plan is active", (await plans.subscriptionIsPaid(sub)) === true);
    const seats = await plans.agentUsage(ids.together);
    check(
      "seats are the standard plan plus the agreement",
      seats.limit === 5,
      `limit ${seats.limit} (professional 3 + agreement 2)`
    );
    const staff = await (await import("../server/staff.js")).staffSeatInfo(ids.together);
    check("staff seats are the union of both", staff.limit === 12, `limit ${staff.limit} (professional 10 + agreement 2)`);
    const access = await plans.subscriptionEntitlement(ids.together, "website_ai");
    check("AI access is granted while both run", access.ok === true, access.code);
    const summary = await plans.subscriptionSummary(ids.together);
    check("the dashboard lists the live agreement", summary.usage.agreements.length === 1, `${summary.usage.agreements.length}`);
    check(
      "features are the union of both",
      summary.usage.features.includes("Dedicated onboarding") &&
        summary.usage.features.some((feature) => /professional|AI agent/i.test(feature)),
      summary.usage.features.join(" | ")
    );
    const offer = await one("select * from custom_offers where id = $1", [ids.togetherOffer]);
    check("the agreement keeps its own end date", new Date(offer.term_ends_at).getTime() === new Date(ids.togetherEnd).getTime());
  }

  /* End the agreement at its agreed term and sweep. */
  await query("update custom_offers set term_ends_at = now() - interval '1 second' where id = $1", [ids.togetherOffer]);
  await expiry.runPlanExpirySweeps();
  {
    const sub = await one("select * from subscriptions where user_id = $1", [ids.together]);
    const offer = await one("select * from custom_offers where id = $1", [ids.togetherOffer]);
    check("the agreement ended at its own end date", Boolean(offer.ended_at), offer.ended_at);
    check("it ended by term, not by an operator", offer.ended_reason === "term", offer.ended_reason);
    check("only its unspent grant was withdrawn", Number(offer.granted_credits_expired_amount) === 1000, `${offer.granted_credits_expired_amount}`);
    check("the purchased 300 credits were kept", Number(sub.bonus_credits) === 300, `${sub.bonus_credits}`);
    check("the standard plan is still active", sub.plan_id === "professional" && sub.status === "active", `${sub.plan_id} ${sub.status}`);
    check("the standard period was not changed", (await plans.subscriptionIsPaid(sub)) === true);
    const seats = await plans.agentUsage(ids.together);
    check("only the agreement's seats stopped", seats.limit === 3, `limit ${seats.limit}`);
    const staff = await (await import("../server/staff.js")).staffSeatInfo(ids.together);
    check("only the agreement's staff seats stopped", staff.limit === 10, `limit ${staff.limit}`);
    const access = await plans.subscriptionEntitlement(ids.together, "website_ai");
    check("AI access stays on through the standard plan", access.ok === true, access.code);
    const summary = await plans.subscriptionSummary(ids.together);
    check("the ended agreement is no longer live", summary.usage.agreements.length === 0);
    check("the ended agreement's feature is gone from the union", !summary.usage.features.includes("Dedicated onboarding"));
  }

  /* ---------- 2. the reverse order: standard lapses first ---------- */
  await query("update subscriptions set current_period_end = now() - interval '1 hour' where user_id = $1", [ids.reverse]);
  await expiry.runPlanExpirySweeps();
  {
    const sub = await one("select * from subscriptions where user_id = $1", [ids.reverse]);
    check("the standard plan lapsed", sub.status === "expired", sub.status);
    check("the standard plan is not paid", (await plans.subscriptionIsPaid(sub)) === false);
    const access = await plans.subscriptionEntitlement(ids.reverse, "website_ai");
    check("the live agreement still grants AI access", access.ok === true, access.code);
    const seats = await plans.agentUsage(ids.reverse);
    check("the live agreement still supplies its seats", seats.limit === 4, `limit ${seats.limit}`);
    const credits = await plans.checkCreditLimit(ids.reverse);
    check("the live agreement's own credits are spendable", creditText(credits) === "open", credits);
    /* Now the agreement reaches its own end. */
    await query("update custom_offers set term_ends_at = now() - interval '1 second' where id = $1", [ids.reverseOffer]);
    await expiry.runPlanExpirySweeps();
    const after = await one("select * from subscriptions where user_id = $1", [ids.reverse]);
    const offer = await one("select * from custom_offers where id = $1", [ids.reverseOffer]);
    check("the agreement ended at its own end date", Boolean(offer.ended_at));
    check("its grant was withdrawn", Number(offer.granted_credits_expired_amount) === 4000, `${offer.granted_credits_expired_amount}`);
    check("nothing is left to grant access", (await plans.subscriptionEntitlement(ids.reverse, "website_ai")).ok === false);
    check("agent seats are zero after both ended", (await plans.agentUsage(ids.reverse)).limit === 0);
    check("the lapsed standard plan was not revived", after.status === "expired", after.status);
  }

  /* ---------- 3. two agreements, different end dates ---------- */
  await query("update custom_offers set term_ends_at = now() - interval '1 second' where id = $1", [ids.soonOffer]);
  await expiry.runPlanExpirySweeps();
  {
    const sub = await one("select * from subscriptions where user_id = $1", [ids.twoDates]);
    const soon = await one("select * from custom_offers where id = $1", [ids.soonOffer]);
    const later = await one("select * from custom_offers where id = $1", [ids.laterOffer]);
    check("only the first agreement ended", Boolean(soon.ended_at) && later.ended_at == null);
    check("the second agreement kept its own end date", new Date(later.term_ends_at).getTime() === new Date(ids.laterEnd).getTime());
    check("the standard plan was not moved", sub.plan_id === "professional" && sub.status === "active", `${sub.plan_id} ${sub.status}`);
    check("the first agreement's grant was withdrawn", Number(soon.granted_credits_expired_amount) === 500, `${soon.granted_credits_expired_amount}`);
    check("the second agreement's grant was kept", Number(later.credits_remaining) === 700, `${later.credits_remaining}`);
    const seats = await plans.agentUsage(ids.twoDates);
    check("only the remaining agreement's seats count", seats.limit === 5, `limit ${seats.limit} (3 + 2)`);
    /* End the second agreement as an operator would end it early. */
    const result = await expiry.endAgreement(ids.twoDates, ids.laterOffer);
    check("an early operator end reports that it ended early", result.endedEarly === true, String(result.endedEarly));
    check("an early operator end keeps the paid-for credits", result.kept === 700 && result.withdrawn === 0, `kept ${result.kept} withdrawn ${result.withdrawn}`);
    const keptOffer = await one("select * from custom_offers where id = $1", [ids.laterOffer]);
    check("the retained grant is marked and cannot be swept later", keptOffer.credits_retained_at != null && Number(keptOffer.credits_remaining) === 700);
    await expiry.runPlanExpirySweeps();
    const keptAfter = await one("select * from subscriptions where user_id = $1", [ids.twoDates]);
    check("a later sweep does not withdraw the retained credits", Number(keptAfter.bonus_credits) === 700, `${keptAfter.bonus_credits}`);
    check("the standard plan still runs", (await plans.subscriptionIsPaid(keptAfter)) === true);
  }

  /* ---------- 4. a standard renewal while an agreement is live ---------- */
  {
    const before = await one("select * from subscriptions where user_id = $1", [ids.renewal]);
    const beforeOffer = await one("select * from custom_offers where id = $1", [ids.renewalOffer]);
    check("the standard plan starts inside its period", (await plans.subscriptionIsPaid(before)) === true);
    /* A verified renewal: new paid period on the standard plan only. */
    await query(
      `update subscriptions
          set status = 'active', ai_enabled = true,
              current_period_end = now() + interval '30 days',
              period_start_at = now(), updated_at = now()
        where user_id = $1`,
      [ids.renewal]
    );
    const after = await one("select * from subscriptions where user_id = $1", [ids.renewal]);
    const afterOffer = await one("select * from custom_offers where id = $1", [ids.renewalOffer]);
    check("the renewal opened the standard period", new Date(after.current_period_end) > new Date(Date.now() + 29 * 24 * 60 * 60 * 1000));
    check("the renewal did not move the agreement", new Date(afterOffer.term_ends_at).getTime() === new Date(ids.renewalEnd).getTime());
    check("the renewal did not recharge the agreement grant", Number(afterOffer.credits_remaining) === 600, `${afterOffer.credits_remaining}`);
    check("the standard plan and the agreement both still grant access", (await plans.subscriptionEntitlement(ids.renewal, "website_ai")).ok === true);
    /* The agreement ends; the renewed standard plan must survive. */
    await query("update custom_offers set term_ends_at = now() - interval '1 second' where id = $1", [ids.renewalOffer]);
    await expiry.runPlanExpirySweeps();
    const final = await one("select * from subscriptions where user_id = $1", [ids.renewal]);
    check("the renewed standard plan survives the agreement end", final.plan_id === "starter" && (await plans.subscriptionIsPaid(final)) === true, `${final.plan_id} ${final.status}`);
    check("the renewed standard period was not shortened", new Date(final.current_period_end) > new Date(Date.now() + 29 * 24 * 60 * 60 * 1000));
    const finalOffer = await one("select * from custom_offers where id = $1", [ids.renewalOffer]);
    check("the agreement's own grant was withdrawn at its end", Number(finalOffer.granted_credits_expired_amount) === 600, `${finalOffer.granted_credits_expired_amount}`);
    check("the standard plan still grants AI access", (await plans.subscriptionEntitlement(ids.renewal, "website_ai")).ok === true);
  }

  /* ---------- 5. a declined offer holds nothing ---------- */
  {
    /* Seeded here, after the earlier sweeps, so the operator's check is the
       first thing that sees it. */
    const userRow = await one(
      `insert into users (full_name, business_name, email, password_hash, email_verified_at, role)
       values ('Declined Customer','Declined Ltd','concurrent-declined@example.com','x',now(),'customer')
       returning *`
    );
    ids.declined = userRow.id;
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, bonus_credits)
       values ($1,'starter','unpaid',false,400)`,
      [ids.declined]
    );
    const reqRow = await one(
      `insert into custom_requests (user_id, kind, title, email, requirements, status)
       values ($1,'subscription','Declined offer','x@example.com','Agreement','approved') returning *`,
      [ids.declined]
    );
    const off = await one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, credits, credits_granted,
          credits_remaining, status, responded_at, activated_at, term_days, term_ends_at)
       values ($1,'Website build',1000,'USD','one-off',100,100,100,'declined',now(),now(),30, now() + interval '30 days')
       returning *`,
      [reqRow.id]
    );
    ids.declinedOffer = off.id;
    const { resyncAccountPlans } = await import("../server/plan-repair.js");
    const dry = await resyncAccountPlans({ userId: ids.declined, dryRun: true });
    check(
      "Check this account finds a declined offer that still holds credits",
      dry.actions.some((item) => item.action === "withdraw-declined-grant"),
      dry.actions.map((item) => item.action).join(", ")
    );
    const applied = await resyncAccountPlans({ userId: ids.declined, dryRun: false });
    check("the repair can apply the declined-offer correction", applied.dryRun === false);
    const sub = await one("select * from subscriptions where user_id = $1", [ids.declined]);
    const offer = await one("select * from custom_offers where id = $1", [ids.declinedOffer]);
    check("the declined grant is withdrawn", Number(offer.granted_credits_expired_amount) === 100, `${offer.granted_credits_expired_amount}`);
    check("the purchased balance is kept", Number(sub.bonus_credits) === 300, `${sub.bonus_credits}`);
    check("the declined offer is marked as granting nothing", offer.ended_reason === "withdrawn");
    check("a second check finds nothing else to do", (await resyncAccountPlans({ userId: ids.declined, dryRun: true })).actions.length === 0);
  }

  /* ---------- 6. the carrier row uses the true latest live end ---------- */
  {
    const { syncCarrierPeriods } = await import("../server/plan-expiry.js");
    await syncCarrierPeriods();
    const sub = await one("select * from subscriptions where user_id = $1", [ids.carrier]);
    check(
      "the carrier row shows the latest live engagement end, not an older date",
      Math.abs(new Date(sub.current_period_end) - new Date(ids.carrierEnd)) < 1000,
      `${sub.current_period_end} vs ${ids.carrierEnd}`
    );
  }

  /* ---------- 7. the running server applies the agreement end by itself ---------- */
  await closeDb();
  const { health, log } = await startServer();
  check("the health probe reports the concurrent-plan engine", health?.plans?.engine === "due-time-v7", health?.plans?.engine);
  check("the health probe reports concurrent plans", health?.plans?.concurrentPlans === true);
  await sleep(5000);
  await stopServer();

  ({ query, one, closeDb } = await import("../server/db.js"));
  const timerOffer = await one("select * from custom_offers where id = $1", [ids.timerOffer]);
  const timerSub = await one("select * from subscriptions where user_id = $1", [ids.timer]);
  check("the timer ended the agreement with no page load", Boolean(timerOffer.ended_at), timerOffer.ended_at);
  check("the timer withdrew only the agreement's grant", Number(timerOffer.granted_credits_expired_amount) === 250, `${timerOffer.granted_credits_expired_amount}`);
  check("the standard plan stayed active through the timer", timerSub.plan_id === "professional" && timerSub.status === "active", `${timerSub.plan_id} ${timerSub.status}`);
  check("the server reached readiness", Boolean(log));

  await closeDb();
} catch (error) {
  console.error(error);
  failures += 1;
  await stopServer().catch(() => {});
}

function creditText(text) {
  return text ? "blocked" : "open";
}

console.log(`\n${failures === 0 ? "all concurrent-plan checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
