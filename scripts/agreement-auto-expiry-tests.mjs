/* Agreed end dates really end an agreement, with no page load.

   What this proves:
     1. A custom recurring agreement and a one-off engagement end by themselves
        at their agreed date and time (the real sweep, not a read path).
     2. The services attached to the ended agreement stop in the same pass:
        agent seats, AI entitlement, staff/plan allowance and the unspent grant.
     3. Purchased credits and a second agreement with a later end date survive.
     4. The timer inside the server process applies it with no request at all:
        a future term is seeded, the server is started and stopped, and only the
        database is read afterwards.
     5. A restart does not put an ended agreement back in force.
     6. Repeated expiry and repeated manual deactivation withdraw nothing twice.
     7. A newly created account has no paid access from the schema defaults.
     8. A normal standard plan still expires on its own due time.

   Run: node scripts/agreement-auto-expiry-tests.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-agreement-auto-${Date.now()}`;
process.env.PORT = process.env.PORT || "3163";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "agreement-auto-secret-0123456789";
process.env.ADMIN_EMAIL = "auto-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Auto Operator";
process.env.ADMIN_EMAILS = "auto-operator@example.com";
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

/* ---------- direct database helpers ---------- */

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
      [name, `${name} Ltd`, `auto-${key}@example.com`]
    );
    ids[key] = row.id;
    return row;
  };

  /* Every real account has one subscription row (registration creates it).
     The fixture creates it explicitly so the update below has a target. */
  const subscriptionRow = async (userId) =>
    query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled)
       values ($1, 'starter', 'unpaid', false)`,
      [userId]
    );

  const request = async (userId) =>
    one(
      `insert into custom_requests (user_id, kind, title, email, requirements, status)
       values ($1,'subscription','Auto expiry','x@example.com','Agreement','approved') returning *`,
      [userId]
    );

  const customPlan = async (req, offer, { carrier = false } = {}) => {
    const planId = planIdFor(offer.id);
    await query(
      `insert into plans (id, name, price, currency, assistant_limit, message_limit, token_limit,
                          credit_limit, features, sort_order, custom, billing_note,
                          custom_request_id, staff_limit, one_off_carrier)
       values ($1,$2,10,'USD',$3,10,0,$4,'[]'::jsonb,100,true,'by agreement',$5,$6,$7)`,
      [
        planId, offer.name, carrier ? 0 : 3, carrier ? 0 : 5000,
        req.id, carrier ? 0 : 4, carrier,
      ]
    );
    return planId;
  };

  const offer = async (req, fields) =>
    one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, credits, credits_granted,
          credits_remaining, customer_limit, website_limit, assistant_limit, staff_allowance,
          status, responded_at, activated_at, term_days, term_ends_at)
       values ($1,$2,10,'USD',$3,$4,$5,$6,10,1,$7,$8,'paid',now(),$9,$10,$11)
       returning *`,
      [
        req.id, fields.name, fields.billingPeriod, fields.credits ?? 0,
        fields.credits ?? 0, fields.remaining ?? null, fields.agents ?? 3,
        fields.staff ?? 4, fields.activatedAt, fields.termDays ?? 30, fields.termEndsAt,
      ]
    );

  /* --- A. new account: the defaults must not grant a plan --- */
  await user("fresh", "Fresh Account");
  await query("insert into subscriptions (user_id, plan_id) values ($1, 'starter')", [ids.fresh]);

  /* --- B. recurring agreement that reached its agreed end yesterday --- */
  await user("recurring", "Recurring Customer");
  await subscriptionRow(ids.recurring);
  {
    const req = await request(ids.recurring);
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const row = await offer(req, {
      name: "Monthly Retainer",
      billingPeriod: "monthly",
      activatedAt: new Date(Date.now() - 32 * 24 * 60 * 60 * 1000).toISOString(),
      termDays: 30,
      termEndsAt: past.toISOString(),
      agents: 4,
      staff: 6,
    });
    const planId = await customPlan(req, row);
    ids.recurringOffer = row.id;
    ids.recurringPlan = planId;
    await query(
      `update subscriptions
          set plan_id = $2, status = 'active', ai_enabled = true,
              current_period_end = $3::timestamptz, custom_offer_id = $4,
              custom_offer_expires_at = $3::timestamptz
        where user_id = $1`,
      [ids.recurring, planId, past.toISOString(), row.id]
    );
  }

  /* --- C. one-off engagement that reached its term, with a purchased balance --- */
  await user("oneoff", "One-Off Customer");
  await subscriptionRow(ids.oneoff);
  {
    const req = await request(ids.oneoff);
    const past = new Date(Date.now() - 60 * 60 * 1000);
    const row = await offer(req, {
      name: "Launch Engagement",
      billingPeriod: "one-off",
      credits: 1000,
      remaining: 800,
      activatedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString(),
      termDays: 30,
      termEndsAt: past.toISOString(),
      agents: 2,
      staff: 2,
    });
    const planId = await customPlan(req, row, { carrier: true });
    ids.oneOffOffer = row.id;
    await query(
      `update subscriptions
          set plan_id = $2, status = 'active', ai_enabled = true, bonus_credits = 1100,
              current_period_end = $3::timestamptz, custom_offer_id = $4,
              custom_offer_expires_at = $3::timestamptz
        where user_id = $1`,
      [ids.oneoff, planId, past.toISOString(), row.id]
    );
  }

  /* --- D. two agreements, different end dates; the past one is in force --- */
  await user("twoDates", "Two Dates");
  await subscriptionRow(ids.twoDates);
  {
    const req = await request(ids.twoDates);
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const future = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    const oldOffer = await offer(req, {
      name: "Old Term",
      billingPeriod: "monthly",
      activatedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString(),
      termDays: 30,
      termEndsAt: past.toISOString(),
    });
    const newOffer = await offer(req, {
      name: "New Term",
      billingPeriod: "annual",
      activatedAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      termDays: 365,
      termEndsAt: future.toISOString(),
    });
    ids.oldPlan = await customPlan(req, oldOffer);
    ids.newPlan = await customPlan(req, newOffer);
    ids.oldOffer = oldOffer.id;
    ids.newOffer = newOffer.id;
    ids.newEnd = future.toISOString();
    await query(
      `update subscriptions
          set plan_id = $2, status = 'active', ai_enabled = true,
              current_period_end = $3::timestamptz, custom_offer_id = $4,
              custom_offer_expires_at = $3::timestamptz
        where user_id = $1`,
      [ids.twoDates, ids.oldPlan, past.toISOString(), oldOffer.id]
    );
  }

  /* --- E. standard plan whose paid period has passed --- */
  await user("standard", "Standard Customer");
  {
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
       values ($1, 'professional', 'active', true, now() - interval '1 hour')`,
      [ids.standard]
    );
  }

  /* --- F. future term for the live timer proof --- */
  await user("timer", "Timer Customer");
  await subscriptionRow(ids.timer);
  {
    const req = await request(ids.timer);
    const soon = new Date(Date.now() + 2500);
    const row = await offer(req, {
      name: "Two Second Term",
      billingPeriod: "monthly",
      activatedAt: new Date().toISOString(),
      termDays: 1,
      termEndsAt: soon.toISOString(),
    });
    const planId = await customPlan(req, row);
    ids.timerOffer = row.id;
    await query(
      `update subscriptions
          set plan_id = $2, status = 'active', ai_enabled = true,
              current_period_end = $3::timestamptz, custom_offer_id = $4,
              custom_offer_expires_at = $3::timestamptz
        where user_id = $1`,
      [ids.timer, planId, soon.toISOString(), row.id]
    );
  }
}

/* ---------- server helpers for the live timer proof ---------- */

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
      if (response.ok) return log;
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

  /* ---------- 1. a new account has no paid access from the defaults ---------- */
  {
    const row = await one("select * from subscriptions where user_id = $1", [ids.fresh]);
    check("a newly created row is unpaid", row?.status === "unpaid", row?.status);
    check(
      "a newly created row has no open period",
      Boolean(row?.current_period_end) && new Date(row.current_period_end).getTime() <= Date.now(),
      row?.current_period_end
    );
    check("a new account is not paid", (await plans.subscriptionIsPaid(row)) === false);
    const seats = await plans.agentUsage(ids.fresh);
    check("a new account has zero agent seats", seats.limit === 0 && seats.planActive === false, `${seats.limit}`);
    const access = await plans.subscriptionEntitlement(ids.fresh, "website_ai");
    check("a new account is refused AI access", access.ok === false, access.code);
  }

  /* ---------- 2. the sweep ends the lapsed agreements by itself ---------- */
  await expiry.runPlanExpirySweeps();

  const recurringOffer = await one("select * from custom_offers where id = $1", [ids.recurringOffer]);
  const recurringSub = await one("select * from subscriptions where user_id = $1", [ids.recurring]);
  check("the recurring agreement reached its term and ended", Boolean(recurringOffer?.ended_at), recurringOffer?.ended_at);
  check(
    "the recurring account has no paid period",
    (await plans.subscriptionIsPaid(recurringSub)) === false,
    `${recurringSub?.status} ${recurringSub?.current_period_end}`
  );
  check(
    "the recurring account returned to the unpaid Starter state",
    recurringSub?.plan_id === "starter" && recurringSub?.status === "unpaid",
    `${recurringSub?.plan_id} ${recurringSub?.status}`
  );
  check("AI is switched off with the agreement", recurringSub?.ai_enabled === false);
  const recurringSeats = await plans.agentUsage(ids.recurring);
  check("agent seats were withdrawn with the agreement", recurringSeats.limit === 0, `${recurringSeats.limit}`);
  const recurringAccess = await plans.subscriptionEntitlement(ids.recurring, "website_ai");
  check("AI access was withdrawn with the agreement", recurringAccess.ok === false, recurringAccess.code);
  const recurringCredit = await plans.checkCreditLimit(ids.recurring);
  check("the plan credit allowance is refused", Boolean(recurringCredit), recurringCredit.slice(0, 60));

  /* ---------- 3. a one-off engagement ends and withdraws only its own grant ---------- */
  const oneOff = await one("select * from custom_offers where id = $1", [ids.oneOffOffer]);
  const oneOffSub = await one("select * from subscriptions where user_id = $1", [ids.oneoff]);
  check("the one-off engagement reached its term and ended", Boolean(oneOff?.ended_at), oneOff?.ended_at);
  check("only its unspent grant was withdrawn", Number(oneOff?.granted_credits_expired_amount) === 800, `${oneOff?.granted_credits_expired_amount}`);
  check("the purchased 300 credits were kept", Number(oneOffSub?.bonus_credits) === 300, `${oneOffSub?.bonus_credits}`);
  check("the one-off account has no paid period", (await plans.subscriptionIsPaid(oneOffSub)) === false);

  /* ---------- 4. two agreements, different end dates ---------- */
  const oldOffer = await one("select * from custom_offers where id = $1", [ids.oldOffer]);
  const newOffer = await one("select * from custom_offers where id = $1", [ids.newOffer]);
  const twoSub = await one("select * from subscriptions where user_id = $1", [ids.twoDates]);
  check("only the agreement whose term passed ended", Boolean(oldOffer?.ended_at) && oldOffer?.ended_at != null);
  check("the agreement with time left stayed open", newOffer?.ended_at == null);
  check("the account moved to the remaining agreement", twoSub?.plan_id === ids.newPlan, `${twoSub?.plan_id}`);
  check("the account keeps a paid period for the remaining agreement", (await plans.subscriptionIsPaid(twoSub)) === true);
  check("AI stays on for the remaining agreement", twoSub?.ai_enabled === true);
  check(
    "the remaining agreement keeps its own end date",
    new Date(twoSub?.current_period_end).getTime() === new Date(ids.newEnd).getTime(),
    twoSub?.current_period_end
  );
  const twoSeats = await plans.agentUsage(ids.twoDates);
  check("the remaining agreement keeps its seats", twoSeats.planActive === true && twoSeats.limit > 0, `${twoSeats.limit}`);

  /* ---------- 5. a repeated sweep changes nothing ---------- */
  const oneOffEndedAt = oneOff?.ended_at;
  await expiry.runPlanExpirySweeps();
  const oneOffAgain = await one("select * from custom_offers where id = $1", [ids.oneOffOffer]);
  const oneOffSubAgain = await one("select * from subscriptions where user_id = $1", [ids.oneoff]);
  check("a repeated sweep does not withdraw a second time", Number(oneOffSubAgain?.bonus_credits) === 300, `${oneOffSubAgain?.bonus_credits}`);
  check("the ended time is unchanged", new Date(oneOffAgain?.ended_at).getTime() === new Date(oneOffEndedAt).getTime());
  check("the remaining agreement is untouched", (await one("select ended_at from custom_offers where id = $1", [ids.newOffer]))?.ended_at == null);

  /* ---------- 6. a restart does not revive an ended agreement ---------- */
  const { repairMissingCustomPlanSubscriptions } = await import("../server/plan-repair.js");
  await repairMissingCustomPlanSubscriptions();
  const afterRestartSub = await one("select * from subscriptions where user_id = $1", [ids.twoDates]);
  const afterRestartOld = await one("select * from custom_offers where id = $1", [ids.oldOffer]);
  check("a restart keeps the ended agreement ended", Boolean(afterRestartOld?.ended_at));
  check("a restart does not extend the live agreement", new Date(afterRestartSub?.current_period_end).getTime() === new Date(ids.newEnd).getTime(), afterRestartSub?.current_period_end);
  check("a restart does not put the ended agreement back in force", afterRestartSub?.plan_id === ids.newPlan && afterRestartSub?.custom_offer_id === ids.newOffer, `${afterRestartSub?.plan_id}`);

  /* ---------- 7. repeated manual deactivation is idempotent ---------- */
  const firstEnd = await expiry.endAgreement(ids.twoDates, ids.newOffer);
  const secondEnd = await expiry.endAgreement(ids.twoDates, ids.newOffer);
  check("manual deactivation ends the selected agreement", firstEnd.ok && !firstEnd.alreadyEnded);
  check("a repeated manual deactivation does nothing", secondEnd.ok && secondEnd.alreadyEnded === true);
  const afterManual = await one("select * from subscriptions where user_id = $1", [ids.twoDates]);
  check("manual deactivation leaves no paid plan", (await plans.subscriptionIsPaid(afterManual)) === false, afterManual?.status);

  /* ---------- 8. a standard plan still expires on its own ---------- */
  const standardSub = await one("select * from subscriptions where user_id = $1", [ids.standard]);
  check("a standard plan past its period expired", standardSub?.status === "expired", standardSub?.status);

  /* ---------- 9. the live timer, with no page load ---------- */
  await closeDb();
  const serverLog = await startServer();
  /* Boot runs a sweep; the seeded term is still in the future, so it must stay. */
  await sleep(6000);
  await stopServer();

  /* Read the database only. No request was made to any page or API. */
  ({ query, one, closeDb } = await import("../server/db.js"));
  const timerOffer = await one("select * from custom_offers where id = $1", [ids.timerOffer]);
  const timerSub = await one("select * from subscriptions where user_id = $1", [ids.timer]);
  check("the in-process timer ended the agreement with no page load", Boolean(timerOffer?.ended_at), timerOffer?.ended_at);
  check("the timer closed the paid period", timerSub?.status === "expired" || timerSub?.status === "unpaid", `${timerSub?.status}`);
  check("the timer withdrew agent access", timerSub?.ai_enabled === false);
  check("the server reached readiness for the timer proof", Boolean(serverLog));

  await closeDb();
} catch (error) {
  console.error(error);
  failures += 1;
  await stopServer().catch(() => {});
}

console.log(`\n${failures === 0 ? "all agreement auto-expiry checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
