/* Agreement independence, per-offer grants and credit accounting.

   Built from the production Expiry Data report: two agreements on one account,
   a one-off grant that is withdrawn while another agreement stays active, a
   grant that shows "Live now" although it was settled, purchased credits that
   must survive an expiry, and a negative "credits used" figure.

   The real server runs against a fresh isolated database. The admin API is
   used for every expiry and reactivation, and the database is read back to
   prove exactly which offer changed.

   Run: node scripts/custom-agreement-expiry-tests.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-agreement-expiry-${Date.now()}`;
process.env.PORT = process.env.PORT || "3157";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "agreement-expiry-secret-0123456789";
process.env.ADMIN_EMAIL = "agreement-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Agreement Operator";
process.env.ADMIN_EMAILS = "agreement-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";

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
const planIdFor = (id) => `custom-${String(id).replace(/-/g, "").slice(0, 12)}`;

const ids = {};

async function seed() {
  const { query, one, closeDb } = await import("../server/db.js");
  const schema = fs.readFileSync("server/schema.sql", "utf8");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }

  const user = async (key, name, creditsUsed = 0, bonus = 0) => {
    const row = await one(
      `insert into users (full_name, business_name, email, password_hash, email_verified_at, role)
       values ($1,$2,$3,'x',now(),'customer') returning *`,
      [name, `${name} Ltd`, `agreement-${key}-${stamp}@example.com`]
    );
    ids[key] = row.id;
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, credits_used, bonus_credits)
       values ($1,'starter','unpaid',false,$2,$3)`,
      [row.id, creditsUsed, bonus]
    );
    return row;
  };

  const request = async (userId, title) =>
    one(
      `insert into custom_requests (user_id, kind, product, title, email, requirements, status)
       values ($1,'subscription','Website chatbot',$2,'x@example.com','Agreement','approved')
       returning *`,
      [userId, title]
    );

  const offer = async (requestRow, fields) =>
    one(
      `insert into custom_offers
         (request_id, name, description, price, currency, billing_period, credits,
          customer_limit, website_limit, assistant_limit, staff_allowance,
          included_features, status, responded_at, activated_at, term_days, term_ends_at,
          granted_credits_expired_at, granted_credits_expired_amount, credits_granted, credits_remaining)
       values ($1,$2,'Agreement',$3,'USD',$4,$5,$6,$7,$8,$9,'Feature','paid',now(),$10,$11,$12,$13,$14,$15,$16)
       returning *`,
      [
        requestRow.id, fields.name, fields.price, fields.billingPeriod, fields.credits ?? 0,
        fields.customerLimit ?? 10, fields.websiteLimit ?? 1, fields.assistantLimit ?? 2,
        fields.staffAllowance ?? 3, fields.activatedAt ?? new Date().toISOString(),
        fields.termDays ?? null, fields.termEndsAt ?? null,
        fields.grantExpiredAt ?? null, fields.grantExpiredAmount ?? null,
        fields.creditsGranted ?? null, fields.creditsRemaining ?? null,
      ]
    );

  const planFor = async (requestRow, offerRow) => {
    const planId = planIdFor(offerRow.id);
    await query(
      `insert into plans (id, name, price, currency, assistant_limit, message_limit, token_limit,
                          credit_limit, features, sort_order, custom, billing_note, custom_request_id)
       values ($1,$2,$3,'USD',$4,$5,0,$6,$7::jsonb,100,true,'by agreement',$8)`,
      [planId, offerRow.name, offerRow.price, offerRow.assistant_limit, offerRow.customer_limit,
       offerRow.credits, JSON.stringify(["Feature"]), requestRow.id]
    );
    return planId;
  };

  const pay = async (userId, amount, planId = "custom") =>
    one(
      `insert into payments (user_id, plan_id, amount, currency, status, method, description, reference, kind, verified_at)
       values ($1,$2,$3,'USD','paid','transfer','Agreement',$4,'custom',now()) returning *`,
      [userId, planId, amount, `SBD-CR-${stamp}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`]
    );

  /* A: two recurring agreements. The subscription is on the newer one. */
  await user("two", "Two Agreements", 0, 500);
  {
    const req = await request(ids.two, "Two agreements");
    const first = await offer(req, { name: "First Monthly", price: 100, billingPeriod: "monthly", credits: 1000 });
    const second = await offer(req, { name: "Second Annual", price: 900, billingPeriod: "annual", credits: 2000 });
    await pay(ids.two, 100, planIdFor(first.id));
    await pay(ids.two, 900, planIdFor(second.id));
    ids.firstPlan = await planFor(req, first);
    ids.secondPlan = await planFor(req, second);
    ids.firstOffer = first.id;
    ids.secondOffer = second.id;
    await query(
      `update subscriptions
          set plan_id = $2, status = 'active', ai_enabled = true,
              custom_offer_id = $3, current_period_end = now() + interval '300 days'
        where user_id = $1`,
      [ids.two, ids.secondPlan, ids.secondOffer]
    );
  }

  /* B: one recurring custom plan plus one one-off engagement. The one-off has
     200 of its 1,000 granted credits spent; 700 bonus credits are purchased. */
  await user("mixed", "Mixed Customer", 0, 1500);
  {
    const req = await request(ids.mixed, "Recurring and one-off");
    const recurring = await offer(req, { name: "Mixed Monthly", price: 120, billingPeriod: "monthly", credits: 4000 });
    await pay(ids.mixed, 120, planIdFor(recurring.id));
    ids.mixedPlan = await planFor(req, recurring);
    ids.mixedOffer = recurring.id;
    await query(
      `update subscriptions
          set plan_id = $2, status = 'active', ai_enabled = true,
              custom_offer_id = $3, current_period_end = now() + interval '30 days'
        where user_id = $1`,
      [ids.mixed, ids.mixedPlan, ids.mixedOffer]
    );
    const oneOff = await offer(req, {
      name: "One Day Event", price: 40, billingPeriod: "one-off", credits: 1000,
      termDays: 1, termEndsAt: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
      creditsGranted: 1000, creditsRemaining: 800,
    });
    await pay(ids.mixed, 40);
    ids.oneOffOffer = oneOff.id;
  }

  /* C: the report's negative usage. It is an upgrade carry-forward, not a
     negative consumption figure. */
  await user("negative", "Negative Usage", -2988.853, 250);
  {
    const req = await request(ids.negative, "Carried forward");
    const off = await offer(req, { name: "Carried Plan", price: 100, billingPeriod: "monthly", credits: 1000 });
    await pay(ids.negative, 100, planIdFor(off.id));
    ids.negativePlan = await planFor(req, off);
    ids.negativeOffer = off.id;
    await query(
      `update subscriptions set plan_id=$2,status='active',ai_enabled=true,custom_offer_id=$3,current_period_end=now()+interval '30 days' where user_id=$1`,
      [ids.negative, ids.negativePlan, ids.negativeOffer]
    );
  }

  /* D: a historical grant with no tracked per-offer remainder. The migration
     must not invent one; expiry must use the legacy capped rule and keep the
     300 purchased credits. */
  await user("legacy", "Legacy Grant", 0, 1300);
  {
    const req = await request(ids.legacy, "Legacy grant");
    const off = await offer(req, {
      name: "Legacy One Off", price: 45, billingPeriod: "one-off", credits: 1000,
      termDays: 30, termEndsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
      creditsGranted: 1000, creditsRemaining: null,
    });
    await pay(ids.legacy, 45);
    ids.legacyOffer = off.id;
  }

  /* E: the selected agreement must come back, not the newest open one. P is
     the ended agreement in force; Q is newer and open but was never chosen. */
  await user("pick", "Selected Agreement", 0, 0);
  {
    /* Separate requests, so the boot repair sees two different agreements. */
    const reqP = await request(ids.pick, "Selected agreement");
    const reqQ = await request(ids.pick, "Other open agreement");
    const p = await offer(reqP, { name: "Older Chosen", price: 70, billingPeriod: "monthly", credits: 500 });
    const q = await offer(reqQ, { name: "Newer Open", price: 80, billingPeriod: "monthly", credits: 600 });
    ids.pickPlan = await planFor(reqP, p);
    ids.openPlan = await planFor(reqQ, q);
    ids.pickOffer = p.id;
    ids.openOffer = q.id;
    await query("update custom_offers set ended_at = now() where id = $1", [p.id]);
    await query(
      `update subscriptions set plan_id=$2,status='expired',ai_enabled=false,custom_offer_id=$3,current_period_end=now()-interval '1 day' where user_id=$1`,
      [ids.pick, ids.pickPlan, p.id]
    );
  }

  /* F: a one-off already settled (grant expired) but still inside its term.
     This is the report shape that wrongly showed "Live now: Yes". */
  await user("settled", "Settled Grant", 0, 0);
  {
    const req = await request(ids.settled, "Settled grant");
    const off = await offer(req, {
      name: "Settled One Off", price: 50, billingPeriod: "one-off", credits: 500,
      termDays: 30, termEndsAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
      creditsGranted: 500, creditsRemaining: 0,
      grantExpiredAt: new Date().toISOString(), grantExpiredAmount: 500,
    });
    await pay(ids.settled, 50);
    ids.settledOffer = off.id;
  }

  await closeDb();
}

let child = null;
function session() {
  let cookie = "";
  return async (path, options = {}) => {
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
    if (text.includes("[plans]") || text.includes("[repair]")) process.stdout.write(`[server] ${text}`);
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

const offerRow = (expiry, id) => (expiry.body.offers || []).find((item) => item.id === id);

try {
  await seed();
  await startServer();

  const admin = session();
  const login = await admin("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  check("operator signs in", login.status === 200, `${login.status}`);

  /* ---------- negative usage is normalised ---------- */
  const negative = await admin(`/api/admin/subscriptions/${ids.negative}/expiry`);
  check("negative usage report reads 0 used, not negative", negative.body.subscription?.creditsUsed === 0, `${negative.body.subscription?.creditsUsed}`);
  check("the balance moved to carried-forward credits", Math.abs(Number(negative.body.subscription?.carriedForwardCredits) - 2988.853) < 0.001, `${negative.body.subscription?.carriedForwardCredits}`);
  check("the report never shows negative consumption", Number(negative.body.subscription?.creditsConsumed) === 0, `${negative.body.subscription?.creditsConsumed}`);

  /* ---------- Live now is per offer ---------- */
  const settled = await admin(`/api/admin/subscriptions/${ids.settled}/expiry`);
  const settledOffer = offerRow(settled, ids.settledOffer);
  check("a settled grant is not live", settledOffer?.live === false, JSON.stringify({ live: settledOffer?.live, grant: settledOffer?.grantState }));

  const two = await admin(`/api/admin/subscriptions/${ids.two}/expiry`);
  check("both agreements are listed separately", (two.body.offers || []).length === 2);
  check("the current agreement is live", offerRow(two, ids.secondOffer)?.live === true);
  check("the other agreement is also live until an operator ends it", offerRow(two, ids.firstOffer)?.live === true);

  /* ---------- expiring one agreement keeps the other ---------- */
  const expireSecond = await admin(`/api/admin/subscriptions/${ids.two}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired", agreementId: ids.secondOffer }),
  });
  check("expiring one agreement succeeds", expireSecond.status === 200, `${expireSecond.status} ${expireSecond.body.error || ""}`);

  const afterExpire = await admin(`/api/admin/subscriptions/${ids.two}/expiry`);
  check("the selected agreement is ended", Boolean(offerRow(afterExpire, ids.secondOffer)?.endedAt), `${offerRow(afterExpire, ids.secondOffer)?.endedAt}`);
  check("the other agreement is still live", offerRow(afterExpire, ids.firstOffer)?.live === true);
  check("the account moved to the remaining agreement", afterExpire.body.subscription?.planId === ids.firstPlan, `${afterExpire.body.subscription?.planId}`);
  check("AI access is still enabled", afterExpire.body.aiAccess === true, `${afterExpire.body.accessReason}`);
  check("the remaining agreement keeps its own credits", offerRow(afterExpire, ids.firstOffer)?.credits === 1000);
  check("purchased credits were preserved", afterExpire.body.subscription?.bonusCredits === 500, `${afterExpire.body.subscription?.bonusCredits}`);

  /* Repeated request is idempotent. */
  const expireAgain = await admin(`/api/admin/subscriptions/${ids.two}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired", agreementId: ids.secondOffer }),
  });
  check("repeated expiry is accepted without changes", expireAgain.status === 200 && expireAgain.body.agreement?.alreadyEnded === true, `${expireAgain.status} ${JSON.stringify(expireAgain.body.agreement || {})}`);
  const stillFirst = await admin(`/api/admin/subscriptions/${ids.two}/expiry`);
  check("repeated expiry did not end the other agreement", offerRow(stillFirst, ids.firstOffer)?.live === true);

  /* Reactivating the selected agreement restores only it. */
  const reactivate = await admin(`/api/admin/subscriptions/${ids.two}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "active", agreementId: ids.secondOffer }),
  });
  check("reactivating one agreement succeeds", reactivate.status === 200, `${reactivate.status} ${reactivate.body.error || ""}`);
  const afterReactivate = await admin(`/api/admin/subscriptions/${ids.two}/expiry`);
  check("the reactivated agreement is live again", offerRow(afterReactivate, ids.secondOffer)?.live === true);
  check("the other agreement was not changed", offerRow(afterReactivate, ids.firstOffer)?.endedAt == null);
  check("no duplicate charges or credits were added", Number((await admin(`/api/admin/subscriptions/${ids.two}/expiry`)).body.subscription?.bonusCredits) === 500);

  /* ---------- one-off end withdraws only its own grant ---------- */
  const mixedBefore = await admin(`/api/admin/subscriptions/${ids.mixed}/expiry`);
  const oneOffBefore = offerRow(mixedBefore, ids.oneOffOffer);
  check("the one-off grant shows its own remaining amount", oneOffBefore?.creditsRemaining === 800, `${oneOffBefore?.creditsRemaining}`);
  check("the one-off is live inside its term", oneOffBefore?.live === true);

  const endOneOff = await admin(`/api/admin/subscriptions/${ids.mixed}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired", agreementId: ids.oneOffOffer }),
  });
  check("ending the one-off succeeds", endOneOff.status === 200, `${endOneOff.status} ${endOneOff.body.error || endOneOff.body.message || ""}`);
  const mixedAfter = await admin(`/api/admin/subscriptions/${ids.mixed}/expiry`);
  const oneOffAfter = offerRow(mixedAfter, ids.oneOffOffer);
  check(
    "an early operator end keeps the one-off's 800 credits",
    mixedAfter.body.subscription?.bonusCredits === 1500,
    `${mixedAfter.body.subscription?.bonusCredits}`
  );
  check("the recurring custom plan stayed in force", mixedAfter.body.subscription?.planId === ids.mixedPlan && mixedAfter.body.subscription?.storedStatus === "active", `${mixedAfter.body.subscription?.planId} ${mixedAfter.body.subscription?.storedStatus}`);
  check("the grant records no withdrawal on an early operator end", oneOffAfter?.grantedCreditsExpiredAmount == null, `${oneOffAfter?.grantedCreditsExpiredAmount}`);
  check("no other agreement was ended", offerRow(mixedAfter, ids.mixedOffer)?.endedAt == null);
  check("the ended one-off is not live", oneOffAfter?.live === false);
  check("the recurring plan is still live", offerRow(mixedAfter, ids.mixedOffer)?.live === true);

  const endAgain = await admin(`/api/admin/subscriptions/${ids.mixed}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired", agreementId: ids.oneOffOffer }),
  });
  check("ending the same one-off twice withdraws nothing more", endAgain.status === 200 && endAgain.body.agreement?.alreadyEnded === true, `${endAgain.status}`);
  const afterTwice = await admin(`/api/admin/subscriptions/${ids.mixed}/expiry`);
  check("purchased credits survive the repeated request", afterTwice.body.subscription?.bonusCredits === 1500, `${afterTwice.body.subscription?.bonusCredits}`);

  /* Reactivating the one-off restores its withdrawn grant once, not twice. */
  const restoreOneOff = await admin(`/api/admin/subscriptions/${ids.mixed}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "active", agreementId: ids.oneOffOffer }),
  });
  check("reactivating the one-off succeeds", restoreOneOff.status === 200, `${restoreOneOff.status} ${restoreOneOff.body.error || ""}`);
  const restoreAgain = await admin(`/api/admin/subscriptions/${ids.mixed}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "active", agreementId: ids.oneOffOffer }),
  });
  check("a repeated reactivation adds no second grant", restoreAgain.status === 200 && restoreAgain.body.agreement?.alreadyActive === true, `${restoreAgain.status}`);
  const afterRestore = await admin(`/api/admin/subscriptions/${ids.mixed}/expiry`);
  check("the restored grant is exactly 800 on top of 700 purchased", afterRestore.body.subscription?.bonusCredits === 1500, `${afterRestore.body.subscription?.bonusCredits}`);
  check("the recurring plan was not duplicated or changed", afterRestore.body.subscription?.planId === ids.mixedPlan, `${afterRestore.body.subscription?.planId}`);

  /* ---------- reactivation restores the selected agreement ---------- */
  const reactivatePick = await admin(`/api/admin/subscriptions/${ids.pick}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "active", agreementId: ids.pickOffer }),
  });
  check("reactivating the selected agreement succeeds", reactivatePick.status === 200, `${reactivatePick.status} ${reactivatePick.body.error || ""}`);
  const pickAfter = await admin(`/api/admin/subscriptions/${ids.pick}/expiry`);
  check("the selected agreement is the one in force", pickAfter.body.subscription?.planId === ids.pickPlan, `${pickAfter.body.subscription?.planId} vs ${ids.pickPlan}`);
  check("the newer open agreement was not chosen or changed", offerRow(pickAfter, ids.openOffer)?.endedAt == null && pickAfter.body.subscription?.customOfferId === ids.pickOffer, `${pickAfter.body.subscription?.customOfferId}`);

  /* ---------- historical grant: conservative, purchased credits kept ---------- */
  const legacyBefore = await admin(`/api/admin/subscriptions/${ids.legacy}/expiry`);
  check("a historical grant has no invented remainder", offerRow(legacyBefore, ids.legacyOffer)?.creditsRemaining === null, `${offerRow(legacyBefore, ids.legacyOffer)?.creditsRemaining}`);
  const endLegacy = await admin(`/api/admin/subscriptions/${ids.legacy}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired", agreementId: ids.legacyOffer }),
  });
  check("ending a historical grant succeeds", endLegacy.status === 200, `${endLegacy.status} ${endLegacy.body.error || ""}`);
  const legacyAfter = await admin(`/api/admin/subscriptions/${ids.legacy}/expiry`);
  check("the historical grant records no withdrawal on an operator end", offerRow(legacyAfter, ids.legacyOffer)?.grantedCreditsExpiredAmount == null, `${offerRow(legacyAfter, ids.legacyOffer)?.grantedCreditsExpiredAmount}`);
  check("the historical grant and the 300 purchased credits are kept", legacyAfter.body.subscription?.bonusCredits === 1300, `${legacyAfter.body.subscription?.bonusCredits}`);

  /* ---------- ownership is enforced ---------- */
  const foreign = await admin(`/api/admin/subscriptions/${ids.two}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "expired", agreementId: ids.oneOffOffer }),
  });
  check("an agreement from another customer is refused", foreign.status === 404, `${foreign.status} ${foreign.body.error || ""}`);

  await stopServer();

  /* ---------- restart keeps every per-offer state ---------- */
  await startServer();
  const admin2 = session();
  await admin2("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  const afterRestart = await admin2(`/api/admin/subscriptions/${ids.mixed}/expiry`);
  check("restart keeps the ended/active state per offer", offerRow(afterRestart, ids.oneOffOffer)?.endedAt == null && offerRow(afterRestart, ids.mixedOffer)?.endedAt == null);
  check("restart does not withdraw or add credits", afterRestart.body.subscription?.bonusCredits === 1500, `${afterRestart.body.subscription?.bonusCredits}`);
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
} finally {
  await stopServer();
}

console.log(failures === 0 ? "\nALL AGREEMENT EXPIRY CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
