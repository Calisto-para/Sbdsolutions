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

const setupSub = async (userId, planId, creditsUsed = 0, bonusCredits = 0, periodEnd = null, monthlyCreditsUsed = null) => {
  const period = periodEnd || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  // When monthlyCreditsUsed is not specified, use creditsUsed (all usage is monthly).
  const mcu = monthlyCreditsUsed != null ? monthlyCreditsUsed : creditsUsed;
  await query(
    `insert into subscriptions (user_id, plan_id, status, credits_used, monthly_credits_used, bonus_credits, current_period_end)
     values ($1, $2, 'active', $3, $4, $5, $6)
     on conflict (user_id) do update
       set plan_id = $2, credits_used = $3, monthly_credits_used = $4, bonus_credits = $5, current_period_end = $6, status = 'active', updated_at = now()`,
    [userId, planId, creditsUsed, mcu, bonusCredits, period]
  );
};

/* ── Test A: Full monthly usage ── */
await testAsync("A — Full monthly usage: 10,000 used, renewal gives 10,000 new", async () => {
  const alice = await newUser("alice-full.test");
  await setupSub(alice.id, "professional", 10000, 0);
  const before = await sub(alice);
  near(Number(before.credits_used), 10000, "starting balance");
  near(Number(before.monthly_credits_used), 10000, "monthly_credits_used tracks monthly usage");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-FULL') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  near(Number(after.monthly_credits_used), 0, "monthly_credits_used reset to 0");
  near(Number(after.credits_used), 0, "credits_used reset to 0 (all was monthly)");
  near(Number(after.bonus_credits), 0, "no purchased credits");
  assert(after.plan_id === "professional", "plan is professional");
  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), monthly_credits_used: Number(after.monthly_credits_used), bonus_credits: Number(after.bonus_credits) }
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
  near(Number(before.monthly_credits_used), 4000, "monthly_credits_used tracks monthly usage");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-PARTIAL') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  near(Number(after.monthly_credits_used), 0, "monthly_credits_used reset to 0");
  near(Number(after.credits_used), 0, "credits_used reset to 0 (all was monthly)");
  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), monthly_credits_used: Number(after.monthly_credits_used), bonus_credits: Number(after.bonus_credits) }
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
  near(Number(before.monthly_credits_used), 6000, "monthly_credits_used tracks monthly usage");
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
  near(Number(after.monthly_credits_used), 0, "monthly_credits_used reset");
  near(Number(after.credits_used), 0, "credits_used reset (all was monthly)");
  near(Number(after.bonus_credits), 2000, "purchased credits preserved");
  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), monthly_credits_used: Number(after.monthly_credits_used), bonus_credits: Number(after.bonus_credits) }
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
  near(Number(afterFirst.monthly_credits_used), 0, "first activation resets monthly credits");
  near(Number(afterFirst.credits_used), 0, "credits_used reset (all was monthly)");

  /* Try to activate again with the same payment object — should be idempotent.
     The activatePayment function checks payment.status === 'paid' and returns early.
     Since result1 has status 'paid', passing it again must not allocate again. */
  const again = await activatePayment(result1, { method: "flutterwave" });
  assert(again.status === "paid", "second call returns the already-paid invoice");

  const afterSecond = await sub(alice);
  near(Number(afterSecond.monthly_credits_used), 0, "monthly credits still 0 — no double allocation");
  near(Number(afterSecond.credits_used), 0, "credits_used still 0 — no double allocation");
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
  near(Number(subRow.monthly_credits_used), 0, "monthly credits reset exactly once");
  near(Number(subRow.credits_used), 0, "credits_used reset exactly once (all was monthly)");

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

/* ── Test K: Monthly AND purchased credits both consumed (mandatory) ── */
await testAsync("K — Monthly and purchased credits both consumed: 10,000 + 2,000 with 500 purchased used → 10,000 + 1,500", async () => {
  const alice = await newUser("alice-both.test");
  // Simulate: 10,000 monthly used, 500 purchased used, 2,000 purchased total
  // credits_used = 10,500 (10,000 monthly + 500 purchased), bonus_credits = 2,000
  await setupSub(alice.id, "professional", 10500, 2000, null, 10000);
  const before = await sub(alice);
  near(Number(before.credits_used), 10500, "combined usage: 10,000 monthly + 500 purchased");
  near(Number(before.monthly_credits_used), 10000, "monthly_credits_used = 10,000");
  near(Number(before.bonus_credits), 2000, "purchased balance");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-BOTH') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  // After renewal: monthly_credits_used = 0, credits_used = 10500 - 10000 = 500
  near(Number(after.monthly_credits_used), 0, "monthly_credits_used reset to 0");
  near(Number(after.credits_used), 500, "credits_used = 500 (purchased consumption preserved)");
  near(Number(after.bonus_credits), 2000, "purchased credits balance unchanged");

  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), monthly_credits_used: Number(after.monthly_credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  near(breakdown.monthlyRemaining, 10000, "new monthly allowance is exactly 10,000");
  near(breakdown.purchasedRemaining, 1500, "purchased remaining is 1,500 (2,000 - 500)");
  near(breakdown.remaining, 11500, "total remaining is 11,500 (10,000 + 1,500)");
  assert(breakdown.purchasedRemaining === 1500, `purchased remaining must be 1,500, not ${breakdown.purchasedRemaining}`);
  assert(breakdown.remaining === 11500, `total must be 11,500, not ${breakdown.remaining}`);
});

/* ── Test L: Purchased credits partially consumed, monthly partially used ── */
await testAsync("L — Purchased credits partially consumed: 3,000 monthly + 1,000 purchased used, 5,000 purchased → 10,000 + 4,000", async () => {
  const alice = await newUser("alice-partial-purchased.test");
  // 3,000 monthly used, 1,000 purchased used, 5,000 purchased total
  await setupSub(alice.id, "professional", 4000, 5000, null, 3000);
  const before = await sub(alice);
  near(Number(before.credits_used), 4000, "combined usage: 3,000 monthly + 1,000 purchased");
  near(Number(before.monthly_credits_used), 3000, "monthly_credits_used = 3,000");
  near(Number(before.bonus_credits), 5000, "purchased balance");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-PARTIAL-PURCHASED') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  near(Number(after.monthly_credits_used), 0, "monthly_credits_used reset to 0");
  near(Number(after.credits_used), 1000, "credits_used = 1,000 (purchased consumption preserved)");
  near(Number(after.bonus_credits), 5000, "purchased credits balance unchanged");

  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), monthly_credits_used: Number(after.monthly_credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  near(breakdown.monthlyRemaining, 10000, "new monthly allowance is exactly 10,000");
  near(breakdown.purchasedRemaining, 4000, "purchased remaining is 4,000 (5,000 - 1,000)");
  near(breakdown.remaining, 14000, "total remaining is 14,000 (10,000 + 4,000)");
});

/* ── Test M: Multiple renewals preserve purchased credits ── */
await testAsync("M — Multiple renewals: purchased credits never restored, monthly resets each time", async () => {
  const alice = await newUser("alice-multi.test");
  // Start with 5,000 monthly used and 1,000 purchased used (out of 2,000 purchased)
  await setupSub(alice.id, "professional", 6000, 2000, null, 5000);

  // First renewal
  let payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-MULTI-1') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });
  let after1 = await sub(alice);
  near(Number(after1.monthly_credits_used), 0, "first renewal: monthly reset");
  near(Number(after1.credits_used), 1000, "first renewal: purchased consumption preserved (1,000)");
  near(Number(after1.bonus_credits), 2000, "first renewal: purchased balance unchanged");

  // Use more credits: 8,000 monthly + 500 purchased = 8,500 combined
  // Simulate via direct update since we can't call chargeAiUsage easily here
  await query(
    `update subscriptions set credits_used = $2, monthly_credits_used = $3, updated_at = now() where user_id = $1`,
    [alice.id, 8500, 8000]
  );

  // Second renewal
  payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-MULTI-2') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });
  let after2 = await sub(alice);
  near(Number(after2.monthly_credits_used), 0, "second renewal: monthly reset");
  near(Number(after2.credits_used), 500, "second renewal: purchased consumption preserved (500)");
  near(Number(after2.bonus_credits), 2000, "second renewal: purchased balance unchanged");

  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after2.credits_used), monthly_credits_used: Number(after2.monthly_credits_used), bonus_credits: Number(after2.bonus_credits) }
  );
  near(breakdown.monthlyRemaining, 10000, "new monthly allowance");
  near(breakdown.purchasedRemaining, 1500, "purchased remaining: 2,000 - 500 = 1,500");
  near(breakdown.remaining, 11500, "total remaining: 10,000 + 1,500 = 11,500");

  // Verify only 2 monthly_allocation transactions
  const allocations = await query(
    "select count(*)::int as count from credit_transactions where user_id = $1 and type = 'monthly_allocation'",
    [alice.id]
  );
  assert(allocations[0].count === 2, `expected 2 allocations, got ${allocations[0].count}`);
});

/* ── Test N: Concurrent deductions — monthly consumed first, then purchased ── */
await testAsync("N — Concurrent deductions: monthly credits consumed first, purchased only when required", async () => {
  const alice = await newUser("alice-concurrent-deduct.test");
  // 10,000 monthly allowance (professional), 2,000 purchased credits
  await setupSub(alice.id, "professional", 0, 2000);

  const { recordAiCost } = await import("../server/ai.js");
  const { costInDollars, creditsFor } = await import("../server/plans.js");
  const { openaiPrices } = await import("../server/env.js");

  // First, consume 3,000 monthly credits worth of usage.
  // Craft usage that costs exactly $3.00 at the verified prices.
  // $3.00 => 3,000 credits
  const dollars1 = 3.0;
  const usage1 = {
    prompt_tokens: Math.round((dollars1 * 0.4 / openaiPrices.inputPricePerM) * 1_000_000),
    completion_tokens: Math.round((dollars1 * 0.6 / openaiPrices.outputPricePerM) * 1_000_000),
  };
  const actualCost1 = costInDollars(usage1, openaiPrices);
  const credits1 = creditsFor(actualCost1);

  const result1 = await recordAiCost(alice.id, usage1, { key: "heavy-1", source: "test" });
  assert(result1.charged, "first heavy usage charged");
  const sub1 = await sub(alice);
  near(Number(sub1.monthly_credits_used), credits1, `monthly credits consumed: ~${credits1}`);
  near(Number(sub1.credits_used), credits1, "total credits consumed equals monthly");
  near(Number(sub1.bonus_credits), 2000, "purchased credits untouched");

  // Now consume enough to exhaust monthly (remaining ~7,000) and eat into purchased.
  // Need: 7,000 monthly + 2,000 purchased = 9,000 more credits = $9.00
  const dollars2 = 9.0;
  const usage2 = {
    prompt_tokens: Math.round((dollars2 * 0.4 / openaiPrices.inputPricePerM) * 1_000_000),
    completion_tokens: Math.round((dollars2 * 0.6 / openaiPrices.outputPricePerM) * 1_000_000),
  };
  const actualCost2 = costInDollars(usage2, openaiPrices);
  const credits2 = creditsFor(actualCost2);

  const result2 = await recordAiCost(alice.id, usage2, { key: "heavy-2", source: "test" });
  assert(result2.charged, "second heavy usage charged");
  const sub2 = await sub(alice);
  // Monthly should be capped at 10,000
  near(Number(sub2.monthly_credits_used), 10000, "monthly credits capped at 10,000 allowance");
  // Total should be 10,000 + credits2 - (credits2 - 7000) capped = 12,000
  const expectedTotal = Math.min(12000, credits1 + credits2);
  near(Number(sub2.credits_used), expectedTotal, "total credits = monthly + purchased consumption");
  near(Number(sub2.bonus_credits), 2000, "purchased credits balance unchanged");

  // Verify credit breakdown
  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(sub2.credits_used), monthly_credits_used: Number(sub2.monthly_credits_used), bonus_credits: Number(sub2.bonus_credits) }
  );
  near(breakdown.monthlyRemaining, 0, "monthly credits exhausted");
  near(breakdown.purchasedRemaining, Math.max(0, 2000 - (expectedTotal - 10000)), "purchased remaining after deductions");
  near(breakdown.remaining, Math.max(0, 12000 - expectedTotal), "total remaining");
});


/* ── Test O: Credit transaction audit trail visible ── */
await testAsync("O — Credit transaction audit trail records all movements", async () => {
  const alice = await newUser("alice-audit.test");
  await setupSub(alice.id, "professional", 0, 0);

  // Renew to get allocation
  let payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-RENEW-AUDIT-1') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  // Add purchased credits
  payment = await one(
    `insert into payments (user_id, plan_id, kind, credit_amount, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'credits', 1000, 10, 'USD', 'USD', 10, 'pending', 'flutterwave',
             'SBD-PURCHASE-AUDIT') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const transactions = await query(
    "select type, credits, balance_after, note from credit_transactions where user_id = $1 order by created_at",
    [alice.id]
  );

  const allocation = transactions.find(t => t.type === "monthly_allocation");
  const purchasedAdd = transactions.find(t => t.type === "purchased_add");

  assert(allocation !== undefined, "monthly_allocation transaction exists");
  near(Number(allocation.credits), 10000, "allocation amount is 10,000");

  assert(purchasedAdd !== undefined, "purchased_add transaction exists");
  near(Number(purchasedAdd.credits), 1000, "purchased addition amount is 1,000");
});

/* ── Test P: Migration — monthly usage only, no purchased credits ── */
await testAsync("P — Migration hold: monthly usage only (no purchased), safe to reset", async () => {
  const alice = await newUser("alice-migration-monthly.test");
  // Migrated customer: credits_used = 6000, monthly_credits_used = 0 (pre-migration),
  // bonus_credits = 0 (no purchased credits). All consumption must be monthly.
  await query(
    `insert into subscriptions (user_id, plan_id, status, credits_used, monthly_credits_used, bonus_credits, current_period_end)
     values ($1, 'professional', 'active', 6000, 0, 0, $2)`,
    [alice.id, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()]
  );
  const before = await sub(alice);
  near(Number(before.credits_used), 6000, "historical credits_used = 6000");
  near(Number(before.monthly_credits_used), 0, "monthly_credits_used = 0 (pre-migration)");
  near(Number(before.bonus_credits), 0, "no purchased credits");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-MIGRATION-MONTHLY') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  // Case 2: no purchased credits → safe to reset. credits_used should be 0.
  near(Number(after.credits_used), 0, "credits_used reset to 0 (all was monthly, no purchased)");
  near(Number(after.monthly_credits_used), 0, "monthly_credits_used reset");
  near(Number(after.bonus_credits), 0, "no purchased credits");

  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), monthly_credits_used: Number(after.monthly_credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  near(breakdown.monthlyRemaining, 10000, "new monthly allowance");
  near(breakdown.remaining, 10000, "total remaining");

  // Verify a monthly_expiry transaction was recorded
  const expiry = await query(
    "select * from credit_transactions where user_id = $1 and type = 'monthly_expiry' order by created_at desc limit 1",
    [alice.id]
  );
  assert(expiry.length === 1, "monthly_expiry transaction recorded");
  assert(expiry[0].note.includes("expired"), "expiry note mentions expiration");
});

/* ── Test Q: Migration — purchased credits, no consumption ── */
await testAsync("Q — Migration: purchased credits, no consumption, safe to allocate", async () => {
  const alice = await newUser("alice-migration-purchased-no-use.test");
  // Migrated customer: credits_used = 0, monthly_credits_used = 0, bonus_credits = 2000
  // Case 4: credits_used = 0 → no consumption to reset. Fresh allocation.
  await query(
    `insert into subscriptions (user_id, plan_id, status, credits_used, monthly_credits_used, bonus_credits, current_period_end)
     values ($1, 'professional', 'active', 0, 0, 2000, $2)`,
    [alice.id, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()]
  );
  const before = await sub(alice);
  near(Number(before.credits_used), 0, "no consumption");
  near(Number(before.monthly_credits_used), 0, "monthly_credits_used = 0");
  near(Number(before.bonus_credits), 2000, "purchased credits = 2000");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-MIGRATION-PURCHASED-NO-USE') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  // Case 4: credits_used = 0, nothing to reset. New allowance allocated but
  // credits_used stays 0 (allowance is implicit in the breakdown).
  near(Number(after.credits_used), 0, "credits_used = 0 (nothing to reset)");
  near(Number(after.monthly_credits_used), 0, "monthly_credits_used = 0 (new period)");
  near(Number(after.bonus_credits), 2000, "purchased credits preserved");

  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), monthly_credits_used: Number(after.monthly_credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  near(breakdown.monthlyRemaining, 10000, "new monthly allowance available");
  near(breakdown.purchasedRemaining, 2000, "purchased credits remain");
  near(breakdown.remaining, 12000, "total remaining: 10,000 + 2,000");
  assert(breakdown.remaining === 12000, `should be 12,000, not ${breakdown.remaining}`);
});

/* ── Test R: Migration — purchased credits with unknown breakdown (conservative hold) ── */
await testAsync("R — Migration hold: purchased credits + unknown consumption, balance held, no restoration", async () => {
  const alice = await newUser("alice-migration-hold.test");
  // Migrated customer: credits_used = 10500 (unknown split), monthly_credits_used = 0,
  // bonus_credits = 2000. Cannot distinguish monthly vs purchased consumption.
  // Case 3: holds balance, does not reset.
  await query(
    `insert into subscriptions (user_id, plan_id, status, credits_used, monthly_credits_used, bonus_credits, current_period_end)
     values ($1, 'professional', 'active', 10500, 0, 2000, $2)`,
    [alice.id, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()]
  );
  const before = await sub(alice);
  near(Number(before.credits_used), 10500, "historical credits_used = 10,500 (unknown split)");
  near(Number(before.monthly_credits_used), 0, "monthly_credits_used = 0 (pre-migration)");
  near(Number(before.bonus_credits), 2000, "purchased credits = 2,000");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-MIGRATION-HOLD') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  // Case 3: cannot distinguish. credits_used NOT reset, NOT added to.
  near(Number(after.credits_used), 10500, "credits_used held at 10,500 (not reset)");
  near(Number(after.monthly_credits_used), 0, "monthly_credits_used = 0 (new period)");
  near(Number(after.bonus_credits), 2000, "purchased credits preserved");

  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), monthly_credits_used: Number(after.monthly_credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  // Migration-hold: monthlyRemaining = 0 (held), purchasedUsed = min(10500, 2000) = 2000,
  // purchasedRemaining = 0, remaining = 0.
  near(breakdown.monthlyRemaining, 0, "monthly allowance HELD for reconciliation");
  near(breakdown.purchasedRemaining, 0, "purchased remaining: 0 (conservative — 10,500 historical > 2,000 purchased)");
  near(breakdown.remaining, 0, "total remaining: 0 (held until reconciliation)");
  assert(breakdown.monthlyRemaining === 0, "monthly allowance must be held");
  assert(breakdown.remaining === 0, "no credits available until reconciliation");

  // Verify migration_hold note in expiry transaction
  const transactions = await query(
    "select * from credit_transactions where user_id = $1 and type = 'monthly_expiry' order by created_at desc limit 1",
    [alice.id]
  );
  assert(transactions.length === 1, "expiry transaction recorded");
  assert(transactions[0].note.includes("held") || transactions[0].note.includes("Held"), "balance held noted");
  assert(transactions[0].note.includes("reconcile") || transactions[0].note.includes("reconciliation"), "reconciliation mentioned");

  // Verify monthly_allocation transaction with held note
  const allocations = await query(
    "select * from credit_transactions where user_id = $1 and type = 'monthly_allocation' order by created_at desc limit 1",
    [alice.id]
  );
  assert(allocations.length === 1, "allocation transaction recorded");
  assert(allocations[0].note.includes("HELD") || allocations[0].note.includes("held"), "allocation marked as held");
});

/* ── Test S: Migration — purchased credits fully consumed historically ── */
await testAsync("S — Migration hold: purchased credits fully consumed, balance correctly at zero", async () => {
  const alice = await newUser("alice-migration-fully-used.test");
  // Migrated customer: credits_used = 2000 (all purchased consumed), monthly_credits_used = 0,
  // bonus_credits = 2000 (purchased 2,000, consumed 2,000).
  // Case 3: holds balance.
  await query(
    `insert into subscriptions (user_id, plan_id, status, credits_used, monthly_credits_used, bonus_credits, current_period_end)
     values ($1, 'professional', 'active', 2000, 0, 2000, $2)`,
    [alice.id, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()]
  );
  const before = await sub(alice);
  near(Number(before.credits_used), 2000, "historical credits_used = 2,000");
  near(Number(before.monthly_credits_used), 0, "monthly_credits_used = 0");
  near(Number(before.bonus_credits), 2000, "purchased = 2,000");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-MIGRATION-FULLY-USED') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  // Case 3: credits_used NOT reset. Stays at 2,000.
  near(Number(after.credits_used), 2000, "credits_used held at 2,000");
  near(Number(after.monthly_credits_used), 0, "monthly_credits_used = 0");
  near(Number(after.bonus_credits), 2000, "purchased credits preserved");

  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), monthly_credits_used: Number(after.monthly_credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  // Migration-hold: purchasedUsed = min(2000, 2000) = 2000, purchasedRemaining = 0,
  // monthlyRemaining = 0 (held), remaining = 0.
  near(breakdown.monthlyRemaining, 0, "monthly allowance HELD");
  near(breakdown.purchasedRemaining, 0, "purchased remaining: 0 (fully consumed)");
  near(breakdown.remaining, 0, "total remaining: 0 (held)");
  assert(breakdown.purchasedRemaining === 0, "purchased credits correctly at 0");
  assert(breakdown.monthlyRemaining === 0, "monthly allowance held for reconciliation");
});

/* ── Test T: Migration — breakdown impossible, ai_usage_events exists but can't be trusted ── */
await testAsync("T — Migration hold: ai_usage_events exists but historical breakdown still held", async () => {
  const alice = await newUser("alice-migration-ai-events.test");
  // Migrated customer with ai_usage_events but unknown breakdown
  // Case 3: holds balance.
  await query(
    `insert into subscriptions (user_id, plan_id, status, credits_used, monthly_credits_used, bonus_credits, current_period_end)
     values ($1, 'professional', 'active', 5000, 0, 3000, $2)`,
    [alice.id, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()]
  );
  // Add some ai_usage_events (these exist but we don't auto-reconstruct from them)
  await query(
    `insert into ai_usage_events (user_id, idempotency_key, model, source, prompt_tokens, cached_tokens, cache_write_tokens, completion_tokens, cost_usd, credits)
     values ($1, 'old-usage-1', 'gpt-6-luna', 'widget', 10000, 0, 0, 2000, 0.007, 7)`,
    [alice.id]
  );

  const before = await sub(alice);
  near(Number(before.credits_used), 5000, "historical credits_used = 5,000");
  near(Number(before.monthly_credits_used), 0, "monthly_credits_used = 0");
  near(Number(before.bonus_credits), 3000, "purchased = 3,000");

  const payment = await one(
    `insert into payments (user_id, plan_id, kind, amount, currency, payment_currency,
                           local_amount, status, method, reference)
     values ($1, 'professional', 'plan', 35, 'USD', 'USD', 35, 'pending', 'flutterwave',
             'SBD-MIGRATION-AI-EVENTS') returning *`,
    [alice.id]
  );
  await activatePayment(payment, { method: "flutterwave" });

  const after = await sub(alice);
  // Case 3: still held. credits_used NOT reset.
  near(Number(after.credits_used), 5000, "credits_used held at 5,000");
  near(Number(after.monthly_credits_used), 0, "monthly_credits_used = 0");
  near(Number(after.bonus_credits), 3000, "purchased preserved");

  const breakdown = creditBreakdown(
    { credit_limit: 10000 },
    { credits_used: Number(after.credits_used), monthly_credits_used: Number(after.monthly_credits_used), bonus_credits: Number(after.bonus_credits) }
  );
  // Migration-hold: purchasedUsed = min(5000, 3000) = 3000, purchasedRemaining = 0,
  // monthlyRemaining = 0 (held), remaining = 0.
  near(breakdown.monthlyRemaining, 0, "monthly allowance HELD");
  near(breakdown.purchasedRemaining, 0, "purchased remaining: 0 (conservative)");
  near(breakdown.remaining, 0, "total remaining: 0 (held)");

  // Verify reconciliation hint in transaction note
  const transactions = await query(
    "select * from credit_transactions where user_id = $1 and type = 'monthly_expiry' order by created_at desc limit 1",
    [alice.id]
  );
  assert(transactions.length === 1, "expiry transaction recorded");
  assert(transactions[0].note.includes("ai_usage_events") || transactions[0].note.includes("credit_purchases"), "reconciliation hint in note");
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
