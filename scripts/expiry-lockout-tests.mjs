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
const { execFileSync } = await import("node:child_process");
/* Read one query in a separate process. Two live PGlite connections on one
   directory can overwrite each other, so the test never opens the database
   beside the running server. */
const readDb = (sql, params = []) =>
  JSON.parse(
    execFileSync(process.execPath, ["scripts/db-query-once.mjs", sql, JSON.stringify(params)], {
      env: { ...process.env },
      encoding: "utf8",
    })
  );
const readOne = (sql, params = []) => readDb(sql, params)[0] || null;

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

  /* D0. an active paid account the operator will deactivate by hand. */
  await user("manual", "Manual Deactivation", "lockout-manual@example.com");
  await subscription(ids.manual, { planId: "professional", status: "active", end: new Date(Date.now() + 20 * 86400_000).toISOString() });
  await paidRecord(ids.manual, "manual", "professional");
  await query(`update subscriptions set bonus_credits = 250, credits_used = 100 where user_id = $1`, [ids.manual]);
  await assistant("manual", ids.manual, "man");
  ids.manualConversation = (await one(
    `insert into conversations (user_id, assistant_id, title, channel, visitor_key, status, last_message_at)
     values ($1,$2,'Manual widget chat','widget','visitormanual1','ai_active',now()) returning *`,
    [ids.manual, (await one("select id from assistants where user_id = $1", [ids.manual])).id]
  )).id;
  ids.manualTicket = (await one(
    `insert into support_tickets (user_id, subject, category, priority, status)
     values ($1,'Manual ticket','general','normal','open') returning *`,
    [ids.manual]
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
  check("health reports manual deactivation", health?.plans?.manualDeactivation === true, JSON.stringify(health?.plans));
  /* Give the boot sweep and the notice pass time to finish. */
  await sleep(2500);
  check("server logged no startup failure", !/statement \d+\/\d+ failed/.test(log), log.slice(0, 300));

  const admin = session();
  const customer = session();
  const agreementCustomer = session();
  const mixedCustomer = session();
  const endingCustomer = session();
  const renewalCustomer = session();
  const manualCustomer = session();

  const adminLogin = await admin("/api/auth/login", { method: "POST", body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }) });
  check("admin login", adminLogin.status === 200, `HTTP ${adminLogin.status} ${JSON.stringify(adminLogin.body)}`);
  const adminMe = await admin("/api/auth/me");
  check("admin session has the operator role", adminMe.status === 200 && adminMe.body.user?.role === "admin", `HTTP ${adminMe.status} ${JSON.stringify(adminMe.body)}`);
  check("expired standard login", (await customer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-standard@example.com", password }) })).status === 200);
  check("expired agreement login", (await agreementCustomer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-agreement@example.com", password }) })).status === 200);
  check("mixed login", (await mixedCustomer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-mixed@example.com", password }) })).status === 200);
  check("ending login", (await endingCustomer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-ending@example.com", password }) })).status === 200);
  check("renewal login", (await renewalCustomer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-renewal@example.com", password }) })).status === 200);
  check("manual login", (await manualCustomer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-manual@example.com", password }) })).status === 200);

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

    const expiry = await admin(`/api/admin/subscriptions/${ids.agreement}/expiry`);
    const offer = (expiry.body.offers || []).find((item) => item.id === ids.agreementOffer) || {};
    check("the agreement ended at its term", Boolean(offer.endedAt), String(offer.endedAt));
    check("its unspent grant was withdrawn", Number(offer.grantedCreditsExpiredAmount) === 1000, String(offer.grantedCreditsExpiredAmount));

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

    const expiry = await admin(`/api/admin/subscriptions/${ids.mixed}/expiry`);
    const offer = (expiry.body.offers || []).find((item) => item.id === ids.mixedOffer) || {};
    check("only the ending agreement closed", Boolean(offer.endedAt), offer.endedAt);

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

  /* ---------- E. manual deactivation is a full stop ---------- */
  {
    const before = await manualCustomer("/api/usage");
    check("manual account starts paid and active", before.body.active === true && before.body.plan?.id === "professional", `${before.body.active} ${before.body.plan?.id}`);
    check("manual account starts with three seats", before.body.agents?.limit === 3, String(before.body.agents?.limit));

    /* Admin -> Subscriptions -> status = Deactivated by operator. */
    const stopped = await admin(`/api/admin/subscriptions/${ids.manual}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "deactivated", reason: "lockout test manual stop" }),
    });
    check("admin can deactivate from Subscriptions", stopped.status === 200, `HTTP ${stopped.status} ${JSON.stringify(stopped.body)}`);

    /* Deactivation blocks sign-in too, so the customer API refuses the old
       session. The account state is read from the record. */
    const blockedUsage = await manualCustomer("/api/usage");
    check("the deactivated account cannot sign in", blockedUsage.status === 403, `HTTP ${blockedUsage.status}`);

    /* Read the authoritative state from the server, not from a second database
       connection while the server is running. */
    const state = await admin(`/api/admin/subscriptions/${ids.manual}/expiry`);
    check("the status says deactivated", state.body.subscription?.storedStatus === "deactivated", JSON.stringify(state.body.subscription?.storedStatus));
    check("the plan pointer is kept", state.body.subscription?.planId === "professional", state.body.subscription?.planId);
    check("the paid period is kept", Boolean(state.body.subscription?.currentPeriodEnd), state.body.subscription?.currentPeriodEnd);
    check("ai_enabled is false", state.body.subscription?.aiEnabled === false, String(state.body.subscription?.aiEnabled));
    check("granted and purchased credits are unchanged", state.body.subscription?.bonusCredits === 250 && state.body.subscription?.creditsUsed === 100, `${state.body.subscription?.bonusCredits}/${state.body.subscription?.creditsUsed}`);
    check("AI access is blocked", state.body.aiAccess === false, String(state.body.aiAccess));

    const agent = await manualCustomer("/api/assistants", { method: "POST", body: JSON.stringify({ name: "Blocked agent" }) });
    check("no new agent while deactivated", agent.status === 401, `HTTP ${agent.status}`);

    const chat = await (await fetch(`${base}/api/widget/${keys.manual}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Hello", visitorId: "visitormanual1" }),
    })).json();
    check("widget AI reply is refused while deactivated", chat.code === "ACCOUNT_DEACTIVATED", JSON.stringify(chat));

    const config = await (await fetch(`${base}/api/widget/${keys.manual}`)).json();
    check("widget reports the service is not active", config.paused === true && config.serviceInactive === true, JSON.stringify(config));

    const start = await (await fetch(`${base}/api/widget/${keys.manual}/conversation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ visitorId: "visitormanual2" }),
    })).json();
    check("widget cannot start a conversation", start.code === "ACCOUNT_DEACTIVATED", JSON.stringify(start));

    const human = await (await fetch(`${base}/api/widget/${keys.manual}/conversation/${ids.manualConversation}/human`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ visitorId: "visitormanual1" }),
    })).json();
    check("talk-to-human is refused while deactivated", human.code === "ACCOUNT_DEACTIVATED", JSON.stringify(human));

    const enquiry = await (await fetch(`${base}/api/widget/${keys.manual}/conversation/${ids.manualConversation}/enquiry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ visitorId: "visitormanual1", email: "enduser@example.com", message: "Call me" }),
    })).json();
    check("offline enquiry is refused while deactivated", enquiry.code === "ACCOUNT_DEACTIVATED", JSON.stringify(enquiry));

    const ticket = await manualCustomer("/api/support", {
      method: "POST",
      body: JSON.stringify({ subject: "Help", message: "This must not open.", category: "general", priority: "normal" }),
    });
    check("new support ticket is refused", [401, 403].includes(ticket.status), `HTTP ${ticket.status}`);

    const reply = await manualCustomer(`/api/support/${ids.manualTicket}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Any update?" }),
    });
    check("existing ticket cannot move forward", [401, 403].includes(reply.status), `HTTP ${reply.status}`);

    const live = await manualCustomer(`/api/live/conversations/${ids.manualConversation}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Support reply" }),
    });
    check("live support cannot reply", [401, 403].includes(live.status), `HTTP ${live.status}`);

    const knowledge = await manualCustomer("/api/knowledge/publish", { method: "POST", body: "{}" });
    check("knowledge cannot be published", [401, 403].includes(knowledge.status), `HTTP ${knowledge.status}`);

    const sync = await manualCustomer("/api/knowledge/website/sync", { method: "POST", body: "{}" });
    check("website sync cannot start", [401, 403].includes(sync.status), `HTTP ${sync.status}`);

    /* Admin -> Users -> Suspend uses the same helper. A second stop must not
       send a second notice. */
    const again = await admin(`/api/admin/users/${ids.manual}`, {
      method: "PATCH",
      body: JSON.stringify({ suspended: true, suspendedReason: "Second click" }),
    });
    check("the Users path uses the same stop", again.status === 200, `HTTP ${again.status}`);

    /* Reactivate from Admin -> Users in one step. */
    const restored = await admin(`/api/admin/users/${ids.manual}`, {
      method: "PATCH",
      body: JSON.stringify({ suspended: false }),
    });
    check("admin reactivation succeeds", restored.status === 200, `HTTP ${restored.status}`);
    const relogin = await manualCustomer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "lockout-manual@example.com", password }) });
    check("the reactivated account can sign in again", relogin.status === 200, `HTTP ${relogin.status}`);

    const after = await manualCustomer("/api/usage");
    check("reactivation restores the paid plan", after.body.active === true && after.body.status === "active" && after.body.plan?.id === "professional", `${after.body.active} ${after.body.status} ${after.body.plan?.id}`);
    check("reactivation restores seats", after.body.agents?.limit === 3, String(after.body.agents?.limit));

    const agentAfter = await manualCustomer("/api/assistants", { method: "POST", body: JSON.stringify({ name: "After reactivation" }) });
    check("agents work again", agentAfter.status === 201, `HTTP ${agentAfter.status}`);
    const configAfter = await (await fetch(`${base}/api/widget/${keys.manual}`)).json();
    check("the widget turns back on", configAfter.paused === false, JSON.stringify(configAfter));
    const ticketAfter = await manualCustomer("/api/support", {
      method: "POST",
      body: JSON.stringify({ subject: "Back", message: "Support works after reactivation.", category: "general", priority: "normal" }),
    });
    check("support opens again", ticketAfter.status === 201, `HTTP ${ticketAfter.status}`);
    const stateAfter = await admin(`/api/admin/subscriptions/${ids.manual}/expiry`);
    check("credits are still unchanged after reactivation", stateAfter.body.subscription?.bonusCredits === 250 && stateAfter.body.subscription?.creditsUsed === 100, `${stateAfter.body.subscription?.bonusCredits}/${stateAfter.body.subscription?.creditsUsed}`);
  }

  await stopServer();
  /* Read the durable notices only after the server has stopped, so one
     database process owns the directory. */
  {
    const expiryNotice = readOne(
      `select * from notifications where user_id = $1 and title = 'Your plan has expired' limit 1`,
      [ids.standard]
    );
    check("customer gets the expiry notice", Boolean(expiryNotice), expiryNotice?.title || "missing");

    const warningNotice = readOne(
      `select * from notifications where user_id = $1 and title like 'Your plan ends on %' limit 1`,
      [ids.ending]
    );
    check("customer gets the pre-expiry warning", Boolean(warningNotice), warningNotice?.title || "missing");

    const agreementNotice = readOne(
      `select * from notifications where user_id = $1 and title = 'Your agreement has expired' limit 1`,
      [ids.agreement]
    );
    check("agreement customer gets the expiry notice", Boolean(agreementNotice), agreementNotice?.title || "missing");

    const adminNotice = readOne(
      `select * from notifications where user_id = (select id from users where role = 'admin' limit 1) and title like 'Account expired:%' limit 1`
    );
    check("operator gets the expiry alert", Boolean(adminNotice), adminNotice?.title || "missing");

    const adminWarning = readOne(
      `select * from notifications where user_id = (select id from users where role = 'admin' limit 1) and title like 'Plan ends soon:%' limit 1`
    );
    check("operator gets the close-to-end alert", Boolean(adminWarning), adminWarning?.title || "missing");

    const eventCounts = readOne(
      `select
         (select count(*)::int from notification_events where key like 'admin-plan-expired:%') as expired,
         (select count(*)::int from notification_events where key like 'admin-plan-ending:%') as ending`
    );
    check("expiry events are recorded once per account", eventCounts.expired === 2, String(eventCounts.expired));
    check("pre-expiry events are recorded once", eventCounts.ending === 1, String(eventCounts.ending));

    const duplicates = readOne(
      `select count(*)::int as count from notifications
        where user_id = $1 and title = 'Your plan has expired'`,
      [ids.standard]
    );
    check("the customer expiry notice exists once", duplicates.count === 1, String(duplicates.count));
  }
  const notice = readOne(
    "select count(*)::int as count from notifications where user_id = $1 and title = 'Your account has been deactivated'",
    [ids.manual]
  );
  check("the customer is told once", notice.count === 1, String(notice.count));
  const noticeEvent = readOne(
    "select count(*)::int as count from notification_events where key like $1",
    [`account-deactivated:${ids.manual}:%`]
  );
  check("the deactivation notice is claimed once", noticeEvent.count === 1, String(noticeEvent.count));
  await closeDb();
} catch (error) {
  console.error(error);
  failures += 1;
  await stopServer().catch(() => {});
}

console.log(`\n${failures === 0 ? "all expiry-lockout checks passed" : `${failures} check(s) failed`}`);
if (failures > 0) console.log("\n--- server log tail ---\n" + (globalThis.__lockoutLog || "").slice(-4000));
setTimeout(() => process.exit(failures === 0 ? 0 : 1), 300);
