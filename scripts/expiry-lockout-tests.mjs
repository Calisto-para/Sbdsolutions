/* Expiry lockout, end to end over HTTP.

   Proves that an account with no live paid plan and no live agreement is back
   to the unpaid state on every path:
     - AI agents and seats cannot be created;
     - the public widget refuses AI replies, new conversations, human handoff
       and offline enquiries;
     - support tickets cannot be opened or moved forward, and live support
       cannot reply;
     - knowledge, website sync and other writes are refused;
     - an expired standard plan, an expired custom agreement and two plans
       where only one ends all behave correctly;
     - renewal restores access with no manual step;
     - the pre-expiry and expiry notices reach the customer and the operators,
       once each.

   Run: node scripts/expiry-lockout-tests.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-expiry-lockout-${Date.now()}`;
process.env.PORT = process.env.PORT || "3171";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "expiry-lockout-secret-0123456789";
process.env.ADMIN_EMAIL = "lockout-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Lockout Operator";
process.env.ADMIN_EMAILS = "lockout-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
process.env.PLAN_EXPIRY_INTERVAL_MS = "500";

const { spawn } = await import("node:child_process");
const fs = (await import("node:fs")).default;
const bcrypt = (await import("bcryptjs")).default;

const base = `http://127.0.0.1:${process.env.PORT}`;
const password = "Str0ngPass!23";
const ids = {};
const keys = {};

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

const applySchema = async (query) => {
  const schema = fs.readFileSync("server/schema.sql", "utf8");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }
};

async function seed(query, one) {
  await applySchema(query);
  const hash = await bcrypt.hash(password, 10);

  const user = async (key, name, email) => {
    const row = await one(
      `insert into users (full_name, business_name, email, password_hash, email_verified_at, role)
       values ($1,$2,$3,$4,now(),'client') returning *`,
      [name, `${name} Ltd`, email, hash]
    );
    ids[key] = row.id;
    return row;
  };

  const assistant = async (key, userId, suffix) => {
    keys[key] = `${suffix}${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`.slice(0, 32);
    const row = await one(
      `insert into assistants (user_id, name, is_active, public_key)
       values ($1,$2,true,$3) returning *`,
      [userId, `${key} assistant`, keys[key]]
    );
    return row;
  };

  const subscription = async (userId, fields) =>
    one(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end, period_start_at)
       values ($1,$2,$3,$4,$5,now()) returning *`,
      [userId, fields.planId, fields.status, fields.aiEnabled !== false, fields.end]
    );

  /* A. expired standard plan with one widget conversation and one open ticket. */
  await user("standard", "Expired Standard", "lockout-standard@example.com");
  await subscription(ids.standard, { planId: "professional", status: "active", end: new Date(Date.now() - 60_000).toISOString() });
  const standardAssistant = await assistant("standard", ids.standard, "std");
  ids.standardConversation = (await one(
    `insert into conversations (user_id, assistant_id, title, channel, visitor_key, status, last_message_at)
     values ($1,$2,'Old widget chat','widget','visitorlockout1','ai_active',now()) returning *`,
    [ids.standard, standardAssistant.id]
  )).id;
  ids.standardTicket = (await one(
    `insert into support_tickets (user_id, subject, category, priority, status)
     values ($1,'Existing ticket','general','normal','open') returning *`,
    [ids.standard]
  )).id;

  /* B. expired custom agreement: its own plan was in force and has lapsed. */
  await user("agreement", "Expired Agreement", "lockout-agreement@example.com");
  const request = await one(
    `insert into custom_requests (user_id, kind, title, email, requirements, status)
     values ($1,'subscription','Chatbot engagement','lockout-agreement@example.com','Agreement','approved') returning *`,
    [ids.agreement]
  );
  const offer = await one(
    `insert into custom_offers
       (request_id, name, price, currency, billing_period, credits, credits_granted,
        credits_remaining, assistant_limit, status, responded_at, activated_at, term_days, term_ends_at)
     values ($1,'Chatbot engagement',25,'USD','one-off',1000,1000,1000,1,'paid',now(),now(),1, now() - interval '1 minute')
     returning *`,
    [request.id]
  );
  ids.agreementOffer = offer.id;
  const customPlanId = `custom-${String(offer.id).replace(/-/g, "").slice(0, 12)}`;
  await query(
    `insert into plans (id, name, price, currency, assistant_limit, message_limit, token_limit,
                        credit_limit, features, sort_order, custom, billing_note,
                        custom_request_id, staff_limit, one_off_carrier)
     values ($1,'Chatbot engagement',25,'USD',1,50,0,0,'[]'::jsonb,100,true,'by agreement',$2,0,true)`,
    [customPlanId, request.id]
  );
  await subscription(ids.agreement, { planId: customPlanId, status: "active", end: new Date(Date.now() - 60_000).toISOString() });
  await query(
    `update subscriptions set bonus_credits = 1000, custom_offer_id = $2 where user_id = $1`,
    [ids.agreement, offer.id]
  );
  await assistant("agreement", ids.agreement, "agr");

  const paidRecord = async (userId, key, planId) =>
    query(
      `insert into payments (user_id, plan_id, amount, currency, status, method, kind, reference, verified_at)
       values ($1,$2,10,'USD','paid','card','plan',$3, now())`,
      [userId, planId, `lockout-${key}-${Date.now()}`]
    );

  /* C. two plans at once: standard stays live, agreement ends. */
  await user("mixed", "Two Plans", "lockout-mixed@example.com");
  await subscription(ids.mixed, { planId: "professional", status: "active", end: new Date(Date.now() + 20 * 86400_000).toISOString() });
  await paidRecord(ids.mixed, "mixed", "professional");
  await assistant("mixed", ids.mixed, "mix");
  const mixedRequest = await one(
    `insert into custom_requests (user_id, kind, title, email, requirements, status)
     values ($1,'subscription','Extra agreement','lockout-mixed@example.com','Agreement','approved') returning *`,
    [ids.mixed]
  );
  ids.mixedOffer = (await one(
    `insert into custom_offers
       (request_id, name, price, currency, billing_period, credits, credits_granted,
        credits_remaining, assistant_limit, status, responded_at, activated_at, term_days, term_ends_at)
     values ($1,'Extra agreement',50,'USD','monthly',500,500,500,2,'paid',now(),now(),30, now() - interval '1 minute')
     returning *`,
    [mixedRequest.id]
  )).id;

  /* D. warning window: the standard plan ends in two days. */
  await user("ending", "Ending Soon", "lockout-ending@example.com");
  await subscription(ids.ending, { planId: "starter", status: "active", end: new Date(Date.now() + 2 * 86400_000).toISOString() });
  await paidRecord(ids.ending, "ending", "starter");

  /* E. an expired account that is restored by an administrator. */
  await user("renewal", "Renewal Customer", "lockout-renewal@example.com");
  await subscription(ids.renewal, { planId: "professional", status: "active", end: new Date(Date.now() - 60_000).toISOString() });
  await assistant("renewal", ids.renewal, "ren");

}

let child = null;
async function startServer() {
  child = spawn(process.execPath, ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (data) => { log += String(data); globalThis.__lockoutLog = log; });
  child.stderr.on("data", (data) => { log += String(data); globalThis.__lockoutLog = log; });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) {
        const health = await response.json();
        if (health.dbReady) return { log, health };
      }
    } catch {
      /* not ready */
    }
    await sleep(400);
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
  await closeDb();

  const { health, log } = await startServer();
  check("server is healthy", health?.ok === true, JSON.stringify(health?.status || health));
  check("health reports full service lockout", health?.plans?.fullServiceLockout === true && health?.plans?.planNotices === true, JSON.stringify(health?.plans));
  /* Give the boot sweep and the notice pass time to finish. */
  await sleep(2500);
  check("server logged no startup failure", !/statement \d+\/\d+ failed/.test(log), log.slice(0, 300));

  const admin = session();
  const customer = session();
  const agreementCustomer = session();
  const mixedCustomer = session();
  const endingCustomer = session();
  const renewalCustomer = session();

  const adminLogin = await admin("/api/auth/login", { method: "POST", body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }) });
  check("admin login", adminLogin.status === 200, `HTTP ${adminLogin.status} ${JSON.stringify(adminLogin.body)}`);
  const adminMe = await admin("/api/auth/me");
  check("admin session has the operator role", adminMe.status === 200 && adminMe.body.user?.role === "admin", `HTTP ${adminMe.status} ${JSON.stringify(adminMe.body)}`);
  check("expired standard login", (await customer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-standard@example.com", password }) })).status === 200);
  check("expired agreement login", (await agreementCustomer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-agreement@example.com", password }) })).status === 200);
  check("mixed login", (await mixedCustomer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-mixed@example.com", password }) })).status === 200);
  check("ending login", (await endingCustomer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-ending@example.com", password }) })).status === 200);
  check("renewal login", (await renewalCustomer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-renewal@example.com", password }) })).status === 200);

  /* ---------- A. expired standard plan ---------- */
  {
    const usage = await customer("/api/usage");
    check("expired standard reports the expired status", usage.body.status === "expired", usage.body.status);
    check("expired standard has no agent seats", usage.body.agents?.limit === 0, String(usage.body.agents?.limit));
    check("expired standard is not active", usage.body.active === false, String(usage.body.active));
    check("expired standard is back on Starter", usage.body.plan?.id === "starter", usage.body.plan?.id);

    const agents = await customer("/api/assistants", { method: "POST", body: JSON.stringify({ name: "New agent" }) });
    check("no new AI agent on an expired plan", agents.status === 403, `HTTP ${agents.status} ${agents.body.error || ""}`);

    const chat = await (await fetch(`${base}/api/widget/${keys.standard}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Are you there?", visitorId: "visitorlockout1" }),
    })).json().then((body) => body);
    check("widget AI reply is refused", chat.code === "SUBSCRIPTION_INACTIVE" && /not active|has ended/i.test(chat.error || ""), JSON.stringify(chat));
    check("no AI conversation was created", (await one("select count(*)::int as count from messages where conversation_id = $1", [ids.standardConversation])).count === 0);

    const start = await (await fetch(`${base}/api/widget/${keys.standard}/conversation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ visitorId: "visitorlockout2" }),
    })).json();
    check("widget cannot start a new conversation", start.code === "SUBSCRIPTION_INACTIVE", JSON.stringify(start));

    const human = await (await fetch(`${base}/api/widget/${keys.standard}/conversation/${ids.standardConversation}/human`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ visitorId: "visitorlockout1" }),
    })).json();
    check("talk-to-human is refused", human.code === "SUBSCRIPTION_INACTIVE", JSON.stringify(human));

    const enquiry = await (await fetch(`${base}/api/widget/${keys.standard}/conversation/${ids.standardConversation}/enquiry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ visitorId: "visitorlockout1", email: "enduser@example.com", message: "Please call me" }),
    })).json();
    check("offline enquiry is refused", enquiry.code === "SUBSCRIPTION_INACTIVE", JSON.stringify(enquiry));

    const config = await (await fetch(`${base}/api/widget/${keys.standard}`)).json();
    check("widget reports the service is not active", config.paused === true && config.serviceInactive === true, JSON.stringify(config));

    const ticket = await customer("/api/support", {
      method: "POST",
      body: JSON.stringify({ subject: "Need help", message: "This ticket should not open.", category: "general", priority: "normal" }),
    });
    check("new support ticket is refused", ticket.status === 403 && ticket.body.code === "SUBSCRIPTION_INACTIVE", `HTTP ${ticket.status}`);

    const reply = await customer(`/api/support/${ids.standardTicket}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Any update?" }),
    });
    check("existing support ticket cannot move forward", reply.status === 403, `HTTP ${reply.status}`);

    const live = await customer(`/api/live/conversations/${ids.standardConversation}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Reply from support" }),
    });
    check("live support cannot reply on an expired account", live.status === 403, `HTTP ${live.status}`);

    const knowledge = await customer("/api/knowledge/publish", { method: "POST", body: "{}" });
    check("knowledge cannot be published", knowledge.status === 403, `HTTP ${knowledge.status}`);

    const sync = await customer("/api/knowledge/website/sync", { method: "POST", body: "{}" });
    check("website sync cannot start", sync.status === 403, `HTTP ${sync.status}`);

    check("reading the account still works", (await customer("/api/usage")).status === 200);
  }

  /* ---------- B. expired custom agreement ---------- */
  {
    const usage = await agreementCustomer("/api/usage");
    check("expired agreement reports no paid access", usage.body.active === false, String(usage.body.active));
    check("expired agreement has no agent seats", usage.body.agents?.limit === 0, String(usage.body.agents?.limit));
    check("expired agreement is back on Starter", usage.body.plan?.id === "starter", usage.body.plan?.id);

    const offer = await one("select * from custom_offers where id = $1", [ids.agreementOffer]);
    check("the agreement ended at its term", Boolean(offer.ended_at) && offer.ended_reason === "term", `${offer.ended_reason} ${offer.ended_at}`);
    check("its unspent grant was withdrawn", Number(offer.granted_credits_expired_amount) === 1000, String(offer.granted_credits_expired_amount));

    const chat = await (await fetch(`${base}/api/widget/${keys.agreement}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Hello", visitorId: "visitoragreement1" }),
    })).json();
    check("agreement widget AI reply is refused", chat.code === "SUBSCRIPTION_INACTIVE", JSON.stringify(chat));

    const ticket = await agreementCustomer("/api/support", {
      method: "POST",
      body: JSON.stringify({ subject: "Help", message: "This ticket should not open.", category: "general", priority: "normal" }),
    });
    check("agreement support ticket is refused", ticket.status === 403, `HTTP ${ticket.status}`);
  }

  /* ---------- C. two plans, only the agreement ends ---------- */
  {
    const usage = await mixedCustomer("/api/usage");
    check("the live standard plan still grants access", usage.body.active === true && usage.body.plan?.id === "professional", `${usage.body.active} ${usage.body.plan?.id}`);
    check("the live standard plan keeps its seats", usage.body.agents?.limit === 3, String(usage.body.agents?.limit));

    const offer = await one("select * from custom_offers where id = $1", [ids.mixedOffer]);
    check("only the ending agreement closed", Boolean(offer.ended_at), offer.ended_at);

    const config = await (await fetch(`${base}/api/widget/${keys.mixed}`)).json();
    check("the live plan's widget is still active", config.paused === false, JSON.stringify(config));

    const ticket = await mixedCustomer("/api/support", {
      method: "POST",
      body: JSON.stringify({ subject: "Still working", message: "The live plan must still allow this.", category: "general", priority: "normal" }),
    });
    check("the live plan can still open a support ticket", ticket.status === 201, `HTTP ${ticket.status}`);
  }

  /* ---------- D. renewal turns everything back on ---------- */
  {
    const before = await renewalCustomer("/api/usage");
    check("renewal target starts expired", before.body.status === "expired" && before.body.agents?.limit === 0, `${before.body.status} ${before.body.agents?.limit}`);

    const activate = await admin(`/api/admin/subscriptions/${ids.renewal}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "active", reason: "lockout regression test renewal" }),
    });
    check("admin activation succeeds", activate.status === 200, `HTTP ${activate.status} ${activate.body.error || ""}`);

    const after = await renewalCustomer("/api/usage");
    check("renewal restores the plan", after.body.active === true && after.body.status === "active", `${after.body.active} ${after.body.status}`);
    check("renewal restores agent seats", after.body.agents?.limit === 3, String(after.body.agents?.limit));

    const agent = await renewalCustomer("/api/assistants", { method: "POST", body: JSON.stringify({ name: "After renewal" }) });
    check("an agent can be created again", agent.status === 201, `HTTP ${agent.status}`);

    const config = await (await fetch(`${base}/api/widget/${keys.renewal}`)).json();
    check("the widget turns back on", config.paused === false, JSON.stringify(config));

    const ticket = await renewalCustomer("/api/support", {
      method: "POST",
      body: JSON.stringify({ subject: "Renewed", message: "Support works again after renewal.", category: "general", priority: "normal" }),
    });
    check("support opens again after renewal", ticket.status === 201, `HTTP ${ticket.status}`);
  }

  /* ---------- F. notices ---------- */
  {
    const expiryNotice = await one(
      `select * from notifications where user_id = $1 and title = 'Your plan has expired' limit 1`,
      [ids.standard]
    );
    check("customer gets the expiry notice", Boolean(expiryNotice), expiryNotice?.title || "missing");

    const warningNotice = await one(
      `select * from notifications where user_id = $1 and title like 'Your plan ends on %' limit 1`,
      [ids.ending]
    );
    check("customer gets the pre-expiry warning", Boolean(warningNotice), warningNotice?.title || "missing");

    const agreementNotice = await one(
      `select * from notifications where user_id = $1 and title = 'Your agreement has expired' limit 1`,
      [ids.agreement]
    );
    check("agreement customer gets the expiry notice", Boolean(agreementNotice), agreementNotice?.title || "missing");

    const adminNotice = await one(
      `select * from notifications where user_id = (select id from users where role = 'admin' limit 1) and title like 'Account expired:%' limit 1`
    );
    check("operator gets the expiry alert", Boolean(adminNotice), adminNotice?.title || "missing");

    const adminWarning = await one(
      `select * from notifications where user_id = (select id from users where role = 'admin' limit 1) and title like 'Plan ends soon:%' limit 1`
    );
    check("operator gets the close-to-end alert", Boolean(adminWarning), adminWarning?.title || "missing");

    const eventCounts = await one(
      `select
         (select count(*)::int from notification_events where key like 'admin-plan-expired:%') as expired,
         (select count(*)::int from notification_events where key like 'admin-plan-ending:%') as ending`
    );
    check("expiry events are recorded once per account", eventCounts.expired === 2, String(eventCounts.expired));
    check("pre-expiry events are recorded once", eventCounts.ending === 1, String(eventCounts.ending));

    const duplicates = await one(
      `select count(*)::int as count from notifications
        where user_id = $1 and title = 'Your plan has expired'`,
      [ids.standard]
    );
    check("the customer expiry notice exists once", duplicates.count === 1, String(duplicates.count));
  }

  await stopServer();
  await closeDb();
} catch (error) {
  console.error(error);
  failures += 1;
  await stopServer().catch(() => {});
}

console.log(`\n${failures === 0 ? "all expiry-lockout checks passed" : `${failures} check(s) failed`}`);
if (failures > 0) console.log("\n--- server log tail ---\n" + (globalThis.__lockoutLog || "").slice(-4000));
setTimeout(() => process.exit(failures === 0 ? 0 : 1), 300);
