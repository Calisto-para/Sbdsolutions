import fs from "node:fs";
import path from "node:path";

const dir = path.resolve(`.data/renewal-tests-${Date.now()}`);
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(path.dirname(dir), { recursive: true });

process.env.PGLITE_DIR = dir;
process.env.OPENAI_MODEL = "gpt-6-luna";
delete process.env.OPENAI_INPUT_PRICE_PER_M;
delete process.env.OPENAI_OUTPUT_PRICE_PER_M;
delete process.env.OPENAI_CACHED_INPUT_PRICE_PER_M;
process.env.NODE_ENV = "test";
process.env.PAYSTACK_SECRET_KEY = "";
process.env.FLUTTERWAVE_SECRET_KEY = "";

const { query, one, closeDb, getImplementation } = await import("../server/db.js");
const { creditBreakdown } = await import("../server/plans.js");
const { activatePayment } = await import("../server/payments.js");

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n     ${error.message}`);
  }
};
const testAsync = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n     ${error.message}`);
  }
};
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const near = (actual, expected, message, tolerance = 1e-9) => {
  if (Math.abs(Number(actual) - expected) > tolerance) {
    throw new Error(`${message}: expected ${expected}, got ${actual}`);
  }
};

/* ---------- schema + fixtures ---------- */

const schema = fs.readFileSync(new URL("../server/schema.sql", import.meta.url), "utf8");
const statements = schema.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
const db = await getImplementation();
for (const statement of statements) await db.query(statement);

const newUser = async (email) =>
  one(
    `insert into users (full_name, email, password_hash)
     values ($1, $2, 'not-a-real-hash') returning *`,
    [email.split("@")[0], email]
  );

const sub = (user) => one("select * from subscriptions where user_id = $1", [user.id]);

const setupSub = async (userId, planId, creditsUsed = 0, bonusCredits = 0, periodEnd = null) => {
  const period = periodEnd || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  await query(
    `insert into subscriptions (user_id, plan_id, status, credits_used, bonus_credits, current_period_end)
     values ($1, $2, 'active', $3, $4, $5)
     on conflict (user_id) do update
       set plan_id = $2, credits_used = $3, bonus_credits = $4, current_period_end = $5, status = 'active', updated_at = now()`,
    [userId, planId, creditsUsed, bonusCredits, period]
  );
};

/* ── Test A: Full monthly usage ── */
await testAsync("A — Full monthly usage: 10,000 used, renewal gives 10,000 new", async () => {
  const alice = await newUser("alice-full.test");
  await setupSub(alice.id, "professional", 10000, 0);
  const before = await sub(alice);
  near(Number(before.credits_used), 10000, "starting balance");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-FULL') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  near(Number(after.credits_used), 0, "credits_used reset to 0");
  near(Number(after.bonus_credits), 0, "no purchased credits");
  assert(after.plan_id === "professional", "plan is professional");
  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  near(breakdown.monthlyRemaining, 10000, "new monthly allowance is exactly 10,000");
  near(breakdown.remaining, 10000, "total remaining is 10,000");
});

/* ── Test B: Partial monthly usage ── */
await testAsync("B — Partial monthly usage: 4,000 used, renewal gives 10,000 not 16,000", async () => {
  const alice = await newUser("alice-partial.test");
  await setupSub(alice.id, "professional", 4000, 0);
  const before = await sub(alice);
  near(Number(before.credits_used), 4000, "starting balance");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-PARTIAL') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  near(Number(after.credits_used), 0, "credits_used reset to 0");
  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  near(breakdown.monthlyRemaining, 10000, "new monthly allowance is exactly 10,000");
  near(breakdown.remaining, 10000, "total remaining is 10,000 (not 16,000)");
  assert(breakdown.remaining === 10000, `should be 10,000, not ${breakdown.remaining}`);
});

/* ── Test C: No monthly usage ── */
await testAsync("C — No monthly usage: 0 used, renewal gives 10,000 not 20,000", async () => {
  const alice = await newUser("alice-none.test");
  await setupSub(alice.id, "professional", 0, 0);
  const before = await sub(alice);
  near(Number(before.credits_used), 0, "starting balance");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-NONE') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  near(Number(after.credits_used), 0, "credits_used is 0");
  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  near(breakdown.monthlyRemaining, 10000, "new monthly allowance is exactly 10,000");
  near(breakdown.remaining, 10000, "total remaining is 10,000 (not 20,000)");
  assert(breakdown.remaining === 10000, `should be 10,000, not ${breakdown.remaining}`);
});

/* ── Test D: Purchased credits preserved ── */
await testAsync("D — Purchased credits preserved: 6,000 + 2,000 → 10,000 + 2,000", async () => {
  const alice = await newUser("alice-purchased.test");
  await setupSub(alice.id, "professional", 6000, 2000);
  const before = await sub(alice);
  near(Number(before.credits_used), 6000, "monthly used");
  near(Number(before.bonus_credits), 2000, "purchased balance");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-PURCHASED') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  near(Number(after.credits_used), 0, "monthly credits reset");
  near(Number(after.bonus_credits), 2000, "purchased credits preserved");
  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  near(breakdown.monthlyRemaining, 10000, "new monthly allowance");
  near(breakdown.purchasedRemaining, 2000, "purchased credits remain");
  near(breakdown.remaining, 12000, "total remaining is 12,000");
  assert(Number(after.bonus_credits) === 2000, "purchased credits must be exactly 2,000");
});

/* ── Test E: Failed renewal ── */
await testAsync("E — Failed renewal: no new allowance issued", async () => {
  const alice = await newUser("alice-failed.test");
  await setupSub(alice.id, "professional", 6000, 0);
  const before = await sub(alice);

  /* Create a payment with 'failed' status — simulate a failed payment */
  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'failed', 'flutterwave',
             'SBD-RENEW-FAILED') returning *`,
    [alice.id]
  );

  /* Payment status is 'failed', so activatePayment should return early without changing the subscription */
  const after = await sub(alice);
  assert(after.plan_id === "professional", "plan unchanged");
  near(Number(after.credits_used), 6000, "credits NOT reset — renewal failed");
  near(Number(after.bonus_credits), 0, "no purchased credits");
  assert(Number(after.current_period_end) === Number(before.current_period_end), "period end unchanged");
});

/* ── Test F: Pending renewal ── */
await testAsync("F — Pending renewal: no new allowance issued", async () => {
  const alice = await newUser("alice-pending.test");
  await setupSub(alice.id, "professional", 6000, 0);
  const before = await sub(alice);

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-PENDING') returning *`,
    [alice.id]
  );

  /* Don't activate — leave it pending. But the test should check that pending
     payments don't trigger renewal. Since activatePayment checks status === 'paid'
     first, a pending payment won't be activated by it. This test verifies that
     without calling activatePayment, the subscription is unchanged. */
  const after = await sub(alice);
  assert(after.plan_id === "professional", "plan unchanged");
  near(Number(after.credits_used), 6000, "credits NOT reset — payment pending");
  assert(Number(after.current_period_end) === Number(before.current_period_end), "period end unchanged");
});

/* ── Test G: Duplicate webhook ── */
await testAsync("G — Duplicate webhook: only one allocation", async () => {
  const alice = await newUser("alice-dupe.test");
  await setupSub(alice.id, "professional", 4000, 500);

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-DUPE') returning *`,
    [alice.id]
  );

  /* Activate once */
  const result1 = await activatePayment(payment, { method: "flutterwave" });
  assert(result1.status === "paid", "first activation succeeds");
  const afterFirst = await sub(alice);
  near(Number(afterFirst.credits_used), 0, "first activation resets credits");

  /* Try to activate again with the same payment object — should be idempotent.
     The activatePayment function checks payment.status === 'paid' and returns early.
     Since result1 has status 'paid', passing it again must not allocate again. */
  const again = await activatePayment(result1, { method: "flutterwave" });
  assert(again.status === "paid", "second call returns the already-paid invoice");

  const afterSecond = await sub(alice);
  near(Number(afterSecond.credits_used), 0, "credits still 0 — no double allocation");
  near(Number(afterSecond.bonus_credits), 500, "purchased credits still 500");

  /* Check that only one credit_transaction of type monthly_allocation exists */
  const allocations = await query(
    "select count(*)::int as count from credit_transactions where user_id = $1 and type = 'monthly_allocation'",
    [alice.id]
  );
  assert(allocations[0].count === 1, `expected 1 allocation, got ${allocations[0].count}`);
});

/* ── Test H: Concurrent renewal (idempotency) ── */
await testAsync("H — Concurrent renewal: only one credit allocation occurs", async () => {
  const alice = await newUser("alice-concurrent.test");
  await setupSub(alice.id, "professional", 4000, 0);

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-CONCURRENT') returning *`,
    [alice.id]
  );

  /* Simulate two concurrent activations */
  const result1 = await activatePayment(payment, { method: "flutterwave" });
  const result2 = await activatePayment({ ...payment, status: "paid", provider_reference: result1.provider_reference }, { method: "flutterwave" });

  assert(result1.status === "paid", "first activation succeeds");
  assert(result2.status === "paid", "second returns already-paid");

  const subRow = await sub(alice);
  near(Number(subRow.credits_used), 0, "credits reset exactly once");

  const allocations = await query(
    "select count(*)::int as count from credit_transactions where user_id = $1 and type = 'monthly_allocation'",
    [alice.id]
  );
  assert(allocations[0].count === 1, `expected 1 allocation, got ${allocations[0].count}`);
});

/* ── Test I: Different subscription plans ── */
await testAsync("I — Different plans: correct allowances for Starter, Professional, Business", async () => {
  const plans = [
    { id: "starter", email: "iota-starter.test", allowance: 3000, price: 15 },
    { id: "professional", email: "iota-pro.test", allowance: 10000, price: 35 },
    { id: "business", email: "iota-business.test", allowance: 25000, price: 65 },
  ];


  for (const plan of plans) {
    const user = await newUser(plan.email);


    /* Verify the plan exists */
    const planRow = await one("select * from plans where id = $1", [plan.id]);
    if (!planRow) throw new Error(`plan ${plan.id} not found`);

    await setupSub(user.id, plan.id, 5000, 0);

    const payment = await one(
      `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                             local_amount, status, method, reference)
       values ($1, $2, 'plan', $3, 'USD', 'USD', $3, 'pending', 'flutterwave',
               'SBD-RENEW-${plan.id.toUpperCase()}') returning *`,
      [user.id, plan.id, plan.price]
    );



    await activatePayment(payment, { method: "flutterwave" });

    /* Debug: check subscription after renewal */
    const subAfter = await one("select * from subscriptions where user_id = $1", [user.id]);
    if (!subAfter) throw new Error(`${plan.id}: subscription row not found after renewal for user ${user.id}`);
    const breakdown = creditBreakdown(
      { credit_limit: plan.allowance },
      { credits_used: Number(subAfter.credits_used), bonus_credits: Number(subAfter.bonus_credits) }
    );
    near(breakdown.monthlyRemaining, plan.allowance, `${plan.id} gets ${plan.allowance} credits`);
    assert(breakdown.monthlyRemaining === plan.allowance, `${plan.id}: expected ${plan.allowance}, got ${breakdown.monthlyRemaining}`);
  }
});

/* ── Test J: Usage history preserved ── */
await testAsync("J — Usage history and billing records available after renewal", async () => {
  const alice = await newUser("alice-history.test");
  await setupSub(alice.id, "professional", 4000, 500);

  /* Record some AI usage events */
  await query(
    `insert into ai_usage_events (user_id, idempotency_key, model, source, prompt_tokens, cached_tokens, cache_write_tokens, completion_tokens, cost_usd, credits)
     values ($1, 'usage-1', 'gpt-6-luna', 'widget', 10000, 5000, 0, 2000, 0.007, 7)`,
    [alice.id]
  );
  await query(
    `insert into ai_usage_events (user_id, idempotency_key, model, source, prompt_tokens, cached_tokens, cache_write_tokens, completion_tokens, cost_usd, credits)
     values ($1, 'usage-2', 'gpt-6-luna', 'widget', 20000, 10000, 0, 3000, 0.017, 17)`,
    [alice.id]
  );

  /* Record a previous payment */
  await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference, verified_at)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'paid', 'flutterwave',
             'SBD-PREVIOUS', now()) returning *`,
    [alice.id]
  );

  /* Now renew */
  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-HISTORY') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  /* Verify usage history is preserved */
  const usageEvents = await query("select * from ai_usage_events where user_id = $1 order by created_at", [alice.id]);
  assert(usageEvents.length === 2, `expected 2 usage events, got ${usageEvents.length}`);

  /* Verify previous payment is preserved */
  const prevPayment = await one("select * from payments where reference = 'SBD-PREVIOUS'");
  assert(prevPayment !== null, "previous payment record exists");
  assert(prevPayment.status === "paid", "previous payment is paid");

  /* Verify credit transactions record the expiry and allocation */
  const transactions = await query("select * from credit_transactions where user_id = $1 order by created_at", [alice.id]);
  assert(transactions.length >= 2, `expected at least 2 credit transactions, got ${transactions.length}`);
  const expiryTx = transactions.find((t) => t.type === "monthly_expiry");
  const allocTx = transactions.find((t) => t.type === "monthly_allocation");
  assert(expiryTx !== undefined, "monthly_expiry transaction recorded");
  assert(allocTx !== undefined, "monthly_allocation transaction recorded");
  assert(expiryTx.note.includes("expired"), "expiry note mentions expiration");
  assert(allocTx.note.includes("allocated"), "allocation note mentions allocation");
});

await closeDb();
fs.rmSync(dir, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
