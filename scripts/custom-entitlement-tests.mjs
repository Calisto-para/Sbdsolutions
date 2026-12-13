/* Own throwaway database, created and migrated here, so this suite never
   depends on a database another suite left behind. */
process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-custom-entitlement-${Date.now()}`;

const { spawn } = await import("node:child_process");
const bcrypt = (await import("bcryptjs")).default;
const fs = (await import("node:fs")).default;
const { one, query, closeDb } = await import("../server/db.js");

const schema = fs.readFileSync("server/schema.sql", "utf8");
for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
  await query(statement);
}

const base = "http://127.0.0.1:3112";
const stamp = Date.now();
const adminEmail = `ce-admin-${stamp}@example.com`;
const customerEmail = `ce-customer-${stamp}@example.com`;
const password = "Str0ngPass!23";
const hash = await bcrypt.hash(password, 10);

for (const [email, name, role] of [
  [adminEmail, "CE Admin", "admin"],
  [customerEmail, "CE Customer", "client"],
]) {
  await one(
    `insert into users (full_name, email, phone, country, password_hash, role, email_verified_at)
     values ($1, $2, '+2348000000000', 'Nigeria', $3, $4, now())
     on conflict (email) do update set role = excluded.role, email_verified_at = now()`,
    [name, email, hash, role]
  );
}

await closeDb();

let child;
/* The next test binds another port but shares the database file, so the
   previous server must be gone before this script finishes. */
async function waitForPortFree() {
  for (let i = 0; i < 30; i++) {
    try { await fetch("http://127.0.0.1:3112/api/health"); await new Promise((r) => setTimeout(r, 200)); }
    catch { return; }
  }
}
let failures = 0;
const check = (label, condition, detail = "") => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures += 1;
};

function session() {
  let cookie = "";
  return async (path, options = {}) => {
    const res = await fetch(base + path, {
      ...options,
      headers: {
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
        ...(options.headers || {}),
      },
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    const text = await res.text();
    let body = {};
    try { body = JSON.parse(text); } catch { body = { raw: text }; }
    return { status: res.status, body };
  };
}
const anon = session();

try {
  child = spawn("node", ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: "3112" },
    stdio: "ignore",
  });
  for (let i = 0; i < 60; i++) {
    try { await fetch(base + "/api/health"); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }

  const admin = session();
  const customer = session();
  check("admin login", (await admin("/api/auth/login", { method: "POST", body: JSON.stringify({ email: adminEmail, password }) })).status === 200);
  check("customer login", (await customer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: customerEmail, password }) })).status === 200);

  const before = await customer("/api/usage");
  check("starts on standard plan", before.body.plan?.id === "starter", before.body.plan?.id);

  const created = await customer("/api/custom-requests", { method: "POST", body: JSON.stringify({
    kind: "subscription", product: "Website chatbot", title: "Custom Growth agreement", email: customerEmail,
    requirements: "We need a bespoke allowance of credits, customers and AI agents for our agency.",
  }) });
  const requestId = created.body.request?.id;
  check("request submitted", created.status === 201, `HTTP ${created.status}`);

  const offerRes = await admin(`/api/admin/custom-requests/${requestId}/offers`, { method: "POST", body: JSON.stringify({
    name: "Custom Growth", description: "Bespoke monthly agreement", price: 120, billingPeriod: "monthly",
    credits: 40000, customerLimit: 7, websiteLimit: 2, includedFeatures: "Priority support",
  }) });
  const offerId = offerRes.body.offer?.id;
  check("offer sent", offerRes.status === 201, `HTTP ${offerRes.status}`);

  const accepted = await customer(`/api/custom-requests/${requestId}/offers/${offerId}/respond`, { method: "POST", body: JSON.stringify({ action: "accept" }) });
  const paymentId = accepted.body.payment?.id;
  check("accepted with invoice", accepted.status === 200 && paymentId, accepted.body.message);

  const afterAccept = await customer("/api/usage");
  check("acceptance alone grants nothing", afterAccept.body.plan?.id === "starter", afterAccept.body.plan?.id);

  /* Current rule: a brand-new unpaid account has no plan, no AI and no
     seats. The old expectation of one free Starter agent was obsolete. */
  const firstAgent = await customer("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Agent one" }) });
  check("no agent on unpaid starter", firstAgent.status === 403, `HTTP ${firstAgent.status}`);
  const blockedOnStarter = await customer("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Agent two" }) });
  check("second agent blocked before activation", blockedOnStarter.status === 403, `HTTP ${blockedOnStarter.status}`);

  const verify = await admin(`/api/admin/payments/${paymentId}/verify`, { method: "POST", body: "{}" });
  check("payment verified", verify.status === 200, `HTTP ${verify.status}`);

  const active = await customer("/api/usage");
  check("custom plan is active", active.body.plan?.custom === true && active.body.plan?.name === "Custom Growth", JSON.stringify(active.body.plan));
  check("credit allowance applied", active.body.credits?.allowance === 40000, active.body.credits?.allowance);
  /* Approved rule: the Website AI Assistant has no unique-visitor/customer
     cap. A custom plan carries its website allowance, and visitor counts stay
     informational only. */
  check(
    "no unique-visitor cap is applied",
    active.body.customers === undefined && Number.isFinite(active.body.visitorsServed),
    `customers=${JSON.stringify(active.body.customers)} visitorsServed=${active.body.visitorsServed}`
  );
  check("AI agent allowance applied", active.body.agents?.limit === 2, active.body.agents?.limit);
  check("renewal date in the future", new Date(active.body.renewalDate) > new Date(), active.body.renewalDate);

  const firstPaidAgent = await customer("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Agent one" }) });
  check("first agent allowed by custom plan", firstPaidAgent.status === 201, `HTTP ${firstPaidAgent.status}`);
  const secondAgent = await customer("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Agent two" }) });
  check("second agent allowed by custom plan", secondAgent.status === 201, `HTTP ${secondAgent.status}`);
  const thirdAgent = await customer("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Agent three" }) });
  check("third agent blocked by custom limit", thirdAgent.status === 403, `HTTP ${thirdAgent.status}`);

  const replay = await admin(`/api/admin/payments/${paymentId}/verify`, { method: "POST", body: "{}" });
  check(
    "payment replay reports nothing left to do",
    replay.status === 200 && replay.body.repaired === false,
    `HTTP ${replay.status} ${JSON.stringify(replay.body.message || replay.body.error)}`
  );
  const afterReplay = await customer("/api/usage");
  check("no duplicate credit grant", afterReplay.body.credits?.purchased === 0 && afterReplay.body.credits?.allowance === 40000, JSON.stringify(afterReplay.body.credits));

  /* A custom plan is a container for agreements, so the current API requires
     the exact agreement instead of expiring the account by user id alone.
     That is deliberate, not a bug; the old one-field body was obsolete. */
  const expire = await admin(`/api/admin/subscriptions/${active.body.userId || (await one("select id from users where email = $1", [customerEmail])).id}`, { method: "PATCH", body: JSON.stringify({ status: "expired", agreementId: offerId }) });
  check("admin can expire the agreement", expire.status === 200, `HTTP ${expire.status} ${expire.body?.error || ""}`);

  const fallback = await customer("/api/usage");
  check("expired custom plan falls back", fallback.body.plan?.id === "starter" && fallback.body.plan?.custom === false, JSON.stringify(fallback.body.plan));
  /* Obsolete expectation removed: an expired account used to display the
     Starter 3,000-credit allowance as if it were available. The current rule
     is that a lapsed account has no plan allowance at all, so only purchased
     credits remain in the balance. */
  check("fallback grants no plan credits", fallback.body.credits?.allowance === 0, fallback.body.credits?.allowance);
  check("usage history preserved", fallback.body.credits?.used === active.body.credits?.used, `${fallback.body.credits?.used}`);
  const blockedAfterExpiry = await customer("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Agent four" }) });
  check("custom allowances no longer apply after expiry", blockedAfterExpiry.status === 403, `HTTP ${blockedAfterExpiry.status}`);

  const adminList = await admin("/api/admin/users?q=" + encodeURIComponent(customerEmail));
  const customerId = adminList.body.users?.[0]?.id;
  if (!customerId) throw new Error("customer id not found");
  await admin(`/api/admin/subscriptions/${customerId}`, { method: "PATCH", body: JSON.stringify({ status: "active", agreementId: offerId }) });
  const restored = await customer("/api/usage");
  check("reactivation restores custom entitlements", restored.body.plan?.custom === true && restored.body.credits?.allowance === 40000, JSON.stringify(restored.body.plan));
} catch (error) {
  console.log("FAIL harness —", error.message);
  failures += 1;
} finally {
  if (child) child.kill();
}
console.log(failures === 0 ? "ALL CUSTOM ENTITLEMENT CHECKS PASSED" : `${failures} FAILURE(S)`);
await waitForPortFree();
setTimeout(() => process.exit(failures === 0 ? 0 : 1), 300);
