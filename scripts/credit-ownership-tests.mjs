/* Credit ownership at the one place that spends credits.

   chargeAiUsage() is the single consumption path. This suite runs it against a
   fresh isolated database and checks that:
     - extra usage is taken from one-off grants, oldest first;
     - a grant never goes below zero;
     - expiry withdraws only what is left of that grant;
     - fully spent grants withdraw nothing and purchased credits are kept;
     - carried-forward credits are spendable and never become negative usage.

   Run: node scripts/credit-ownership-tests.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-credit-ownership-${Date.now()}`;
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "credit-ownership-secret-0123456789";

const fs = (await import("node:fs")).default;

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

try {
  const { query, one, closeDb } = await import("../server/db.js");
  const { chargeAiUsage, creditBreakdown } = await import("../server/plans.js");
  const { withdrawOfferGrant } = await import("../server/plan-expiry.js");

  const schema = fs.readFileSync("server/schema.sql", "utf8");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }

  const user = async (email) =>
    (await one(
      `insert into users (full_name, email, password_hash, email_verified_at, role)
       values ('Credit Test',$1,'x',now(),'customer') returning *`,
      [email]
    )).id;

  const setup = async (key, { creditsUsed = 0, bonus = 0, carried = 0, grant = 800 } = {}) => {
    const userId = await user(`credit-${key}@example.com`);
    await query(
      `insert into plans (id, name, price, currency, assistant_limit, message_limit, token_limit,
                          credit_limit, features, sort_order, custom, custom_request_id)
       values ($1,'Credit Plan',10,'USD',1,10,0,1000,'[]'::jsonb,100,true,gen_random_uuid())`,
      [`credit-plan-${key}`]
    );
    await query(
      `insert into subscriptions
         (user_id, plan_id, status, ai_enabled, credits_used, bonus_credits,
          carried_forward_credits, monthly_credits_used, current_period_end)
       values ($1,$2,'active',true,$3,$4,$5,1000, now() + interval '30 days')`,
      [userId, `credit-plan-${key}`, creditsUsed, bonus, carried]
    );
    const req = await one(
      `insert into custom_requests (user_id, kind, title, email, requirements, status)
       values ($1,'subscription','Credit grant','x@example.com','Grant','approved') returning *`,
      [userId]
    );
    const offer = await one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, status, credits, credits_granted,
          credits_remaining, activated_at, term_ends_at)
       values ($1,'Credit Grant',10,'USD','one-off','paid',1000,1000,$2,now(), now() + interval '10 days')
       returning *`,
      [req.id, grant]
    );
    return { userId, offer };
  };

  /* A: 800 of a 1,000 grant left, 700 purchased. Extra usage takes the grant. */
  const a = await setup("a", { bonus: 1500, grant: 800 });
  await chargeAiUsage(a.userId, 0.1);
  let offer = (await query("select credits_remaining from custom_offers where id = $1", [a.offer.id]))[0];
  check("100 extra credits come from the one-off grant", Number(offer.credits_remaining) === 700, `${offer.credits_remaining}`);
  await chargeAiUsage(a.userId, 0.8);
  offer = (await query("select credits_remaining from custom_offers where id = $1", [a.offer.id]))[0];
  check("a grant never goes below zero", Number(offer.credits_remaining) === 0, `${offer.credits_remaining}`);
  let sub = (await query("select bonus_credits, credits_used from subscriptions where user_id = $1", [a.userId]))[0];
  check("spending never changes the purchased balance", Number(sub.bonus_credits) === 1500, `${sub.bonus_credits}`);
  const withdrawSpent = await withdrawOfferGrant({
    ...(await one("select * from custom_offers where id = $1", [a.offer.id])),
    user_id: a.userId,
  });
  check("a fully spent grant withdraws nothing", withdrawSpent.withdrawn === 0, `${withdrawSpent.withdrawn}`);
  sub = (await query("select bonus_credits from subscriptions where user_id = $1", [a.userId]))[0];
  check("purchased credits stay after a fully spent grant ends", Number(sub.bonus_credits) === 1500, `${sub.bonus_credits}`);

  /* B: partial grant. Expiry withdraws only the remainder. */
  const b = await setup("b", { bonus: 1500, grant: 700 });
  await chargeAiUsage(b.userId, 0.1);
  offer = (await one("select * from custom_offers where id = $1", [b.offer.id]));
  check("the partial grant tracks 600 left", Number(offer.credits_remaining) === 600, `${offer.credits_remaining}`);
  const partial = await withdrawOfferGrant({ ...offer, user_id: b.userId });
  check("only the remaining 600 are withdrawn", partial.withdrawn === 600, `${partial.withdrawn}`);
  sub = (await query("select bonus_credits from subscriptions where user_id = $1", [b.userId]))[0];
  check("the other 900 extra credits are kept", Number(sub.bonus_credits) === 900, `${sub.bonus_credits}`);
  const once = await withdrawOfferGrant({ ...offer, user_id: b.userId });
  check("a repeated withdrawal takes nothing", once.withdrawn === 0, `${once.withdrawn}`);

  /* C: carried-forward credits are spendable and never negative. */
  const c = await setup("c", { carried: 500, grant: null });
  await query("update custom_offers set credits = 0, credits_remaining = null where id = $1", [c.offer.id]);
  await chargeAiUsage(c.userId, 0.2);
  sub = await one("select credits_used, carried_forward_credits, bonus_credits from subscriptions where user_id = $1", [c.userId]);
  check("carried-forward credits are available", Number(sub.credits_used) === 200 && Number(sub.carried_forward_credits) === 500, `${sub.credits_used} / ${sub.carried_forward_credits}`);
  const plan = await one("select * from plans where id = 'credit-plan-c'");
  const breakdown = creditBreakdown(plan, sub);
  check("the remaining balance includes carried-forward credits", breakdown.remaining === 1300, `${breakdown.remaining}`);
  await chargeAiUsage(c.userId, 2);
  sub = await one("select credits_used from subscriptions where user_id = $1", [c.userId]);
  check("usage never becomes negative and stops at the limit", Number(sub.credits_used) === 1500, `${sub.credits_used}`);

  /* D: old negative storage is still read as carried-forward balance. */
  const d = await setup("d", { creditsUsed: -400, bonus: 0, grant: null });
  await query("update custom_offers set credits = 0, credits_remaining = null where id = $1", [d.offer.id]);
  const legacySub = await one("select * from subscriptions where user_id = $1", [d.userId]);
  const legacyPlan = await one("select * from plans where id = 'credit-plan-d'");
  const legacyBreakdown = creditBreakdown(legacyPlan, legacySub);
  check("a legacy negative value reads as 400 carried forward", legacyBreakdown.carriedForward === 400, `${legacyBreakdown.carriedForward}`);
  check("legacy negative storage is not shown as negative use", legacyBreakdown.consumed === 0, `${legacyBreakdown.consumed}`);

  await closeDb();
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
}

console.log(failures === 0 ? "\nALL CREDIT OWNERSHIP CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
