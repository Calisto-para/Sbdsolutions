/* WhatsApp foundation checks (provider-free part).

   Proves that:
     - the five WhatsApp plans exist with the owner's prices and limits, and
       the website plans are untouched;
     - an account with no verified payment gets no WhatsApp reply;
     - replies stop exactly at the plan reply limit;
     - customers stop exactly at the plan customer limit;
     - expiry and admin deactivation stop the channel, and reactivation
       restores it;
     - the operator can reset the reply counter and stop the channel;
     - the website plan lists never include a WhatsApp plan.

   Run: node scripts/whatsapp-foundation-tests.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-whatsapp-${Date.now()}`;
process.env.PORT = process.env.PORT || "3196";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "whatsapp-foundation-secret-0123456789";
process.env.ADMIN_EMAIL = "wa-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "WhatsApp Operator";
process.env.ADMIN_EMAILS = "wa-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
process.env.PLAN_EXPIRY_INTERVAL_MS = "600000";

const { spawn } = await import("node:child_process");
const fs = (await import("node:fs")).default;
const bcrypt = (await import("bcryptjs")).default;

const base = `http://127.0.0.1:${process.env.PORT}`;
const password = "StrongPass123!";
const ids = {};
let planRows = [];

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function session() {
  let cookie = "";
  return async (path, options = {}) => {
    const response = await fetch(base + path, {
      ...options,
      headers: {
        "content-type": "application/json",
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

async function seed(query, one) {
  const schema = fs.readFileSync("server/schema.sql", "utf8");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }
  planRows = await query("select * from plans order by sort_order asc");

  const hash = await bcrypt.hash(password, 10);
  const user = async (key, email) => {
    const row = await one(
      `insert into users (full_name, business_name, email, password_hash, email_verified_at, role)
       values ($1, $2, $3, $4, now(), 'client') returning *`,
      [`${key} Customer`, `${key} Ltd`, email, hash]
    );
    ids[key] = row.id;
    return row;
  };
  const subscribe = async (key, status, end, { paid = true, planId = "professional" } = {}) => {
    await one(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end, period_start_at)
       values ($1, $2, $3, $4, $5, now()) returning *`,
      [ids[key], planId, status, paid, end]
    );
    if (paid) {
      await query(
        `insert into payments (user_id, plan_id, amount, currency, status, method, kind, reference, verified_at)
         values ($1, $2, $3, 'USD', 'paid', 'card', 'plan', $4, now())`,
        [ids[key], planId, planId === "starter" ? 15 : 35, `wa-${key}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`]
      );
    }
  };
  const channel = async (key, planId, fields = {}) =>
    one(
      `insert into whatsapp_channels (user_id, plan_id, business_number, status, replies_used, customers_used)
       values ($1, $2, $3, $4, $5, $6) returning *`,
      [
        ids[key],
        planId,
        fields.businessNumber || `+234900000${Object.keys(ids).length}`,
        fields.status || "active",
        fields.repliesUsed || 0,
        fields.customersUsed || 0,
      ]
    );

  const future = new Date(Date.now() + 20 * 86400_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();

  await user("unpaid", "wa-unpaid@example.com");
  await subscribe("unpaid", "unpaid", new Date().toISOString(), { paid: false });

  await user("paid", "wa-paid@example.com");
  await subscribe("paid", "active", future);

  await user("repliesok", "wa-replies-ok@example.com");
  await subscribe("repliesok", "active", future);
  await channel("repliesok", "whatsapp-basic", { repliesUsed: 999 });

  await user("repliesmax", "wa-replies-max@example.com");
  await subscribe("repliesmax", "active", future);
  await channel("repliesmax", "whatsapp-basic", { repliesUsed: 1000 });

  await user("customersok", "wa-customers-ok@example.com");
  await subscribe("customersok", "active", future);
  await channel("customersok", "whatsapp-basic", { customersUsed: 49 });

  await user("customersmax", "wa-customers-max@example.com");
  await subscribe("customersmax", "active", future);
  await channel("customersmax", "whatsapp-basic", { customersUsed: 50 });

  await user("unlimited", "wa-unlimited@example.com");
  await subscribe("unlimited", "active", future);
  await channel("unlimited", "whatsapp-enterprise", { repliesUsed: 5000, customersUsed: 5000 });

  await user("lapsed", "wa-lapsed@example.com");
  await subscribe("lapsed", "active", past);
  await channel("lapsed", "whatsapp-basic");

  await user("planend", "wa-plan-end@example.com");
  await subscribe("planend", "active", future);
  await channel("planend", "whatsapp-basic");

  await user("manual", "wa-manual@example.com");
  await subscribe("manual", "active", future);
  await channel("manual", "whatsapp-basic");

  await user("stopme", "wa-stopme@example.com");
  await subscribe("stopme", "active", future);
  await channel("stopme", "whatsapp-basic");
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
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) {
        const health = await response.json();
        if (health.dbReady) return log;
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
    setTimeout(resolve, 4000);
  });
  child = null;
  await sleep(300);
}

const byPlan = (id) => planRows.find((plan) => plan.id === id);
const channelOf = (channels, key) => channels.find((row) => row.userId === ids[key]) || null;

try {
  const { query, one, closeDb } = await import("../server/db.js");
  await seed(query, one);
  await closeDb();

  /* ---------- the plan rows ---------- */
  {
    const website = planRows.filter((plan) => plan.channel_type === "website");
    const whatsapp = planRows.filter((plan) => plan.channel_type === "whatsapp");
    check("four website plans remain", website.length === 4, `${website.length} rows`);
    check(
      "website plan ids are unchanged",
      ["starter", "professional", "business", "enterprise"].every((id) => website.some((plan) => plan.id === id)),
      website.map((plan) => plan.id).join(",")
    );
    check(
      "website prices are unchanged",
      Number(byPlan("starter").price) === 15 && Number(byPlan("professional").price) === 35 && Number(byPlan("business").price) === 65,
      website.map((plan) => `${plan.id}:${plan.price}`).join(" ")
    );
    check("five WhatsApp plans exist", whatsapp.length === 5, `${whatsapp.length} rows`);

    const expected = [
      ["whatsapp-basic", "Basic", 10, 1000, 50],
      ["whatsapp-starter", "Starter", 42, 3500, 500],
      ["whatsapp-professional", "Professional", 82, 6000, 1000],
      ["whatsapp-business", "Business", 132, 11000, 2000],
    ];
    for (const [id, name, price, replies, customers] of expected) {
      const plan = byPlan(id);
      check(
        `${name} has the owner's price and limits`,
        Boolean(plan) &&
          Number(plan.price) === price &&
          Number(plan.reply_limit) === replies &&
          Number(plan.customer_limit) === customers,
        plan ? `${plan.price} / ${plan.reply_limit} / ${plan.customer_limit}` : "missing"
      );
      check(`${name} carries no credit allowance`, plan && plan.credit_limit == null, String(plan?.credit_limit));
    }
    const enterprise = byPlan("whatsapp-enterprise");
    check(
      "WhatsApp Enterprise has no fixed limits",
      Boolean(enterprise) && enterprise.reply_limit == null && enterprise.customer_limit == null && enterprise.custom === true,
      JSON.stringify({ reply: enterprise?.reply_limit, customers: enterprise?.customer_limit, custom: enterprise?.custom })
    );
  }

  const log = await startServer();
  check("server starts with the new schema", !/statement \d+\/\d+ failed/.test(log), log.slice(0, 200));

  const admin = session();
  const unpaid = session();
  const paid = session();
  check(
    "operator signs in",
    (await admin("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
    })).status === 200
  );
  check(
    "unpaid customer signs in",
    (await unpaid("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "wa-unpaid@example.com", password }),
    })).status === 200
  );
  check(
    "paid customer signs in",
    (await paid("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "wa-paid@example.com", password }),
    })).status === 200
  );

  /* ---------- the admin screen data ---------- */
  const first = await admin("/api/admin/whatsapp");
  check("admin WhatsApp list loads", first.status === 200 && Array.isArray(first.body.channels), `HTTP ${first.status}`);
  check("admin list offers the WhatsApp plans", first.body.plans?.length === 5, String(first.body.plans?.length));

  /* ---------- no payment, no WhatsApp access ---------- */
  {
    const enabled = await admin("/api/admin/whatsapp", {
      method: "POST",
      body: JSON.stringify({ userId: ids.unpaid, planId: "whatsapp-basic", businessNumber: "+2348011111111" }),
    });
    check("operator can turn WhatsApp on", enabled.status === 201, `HTTP ${enabled.status} ${enabled.body.error || ""}`);
    const view = await unpaid("/api/whatsapp");
    check("unpaid account sees the channel", view.status === 200 && view.body.enabled === true, `HTTP ${view.status}`);
    check("unpaid account cannot send an AI reply", view.body.canReply === false, String(view.body.canReply));
    check("the refusal gives a clear reason", String(view.body.reason || "").length > 20, view.body.reason || "");
  }

  /* ---------- paid account and the reply counter ---------- */
  {
    const enabled = await admin("/api/admin/whatsapp", {
      method: "POST",
      body: JSON.stringify({ userId: ids.paid, planId: "whatsapp-basic", businessNumber: "+2348022222222" }),
    });
    check("operator can turn WhatsApp on for a paid account", enabled.status === 201, `HTTP ${enabled.status}`);
    const view = await paid("/api/whatsapp");
    check("paid account can send an AI reply", view.body.canReply === true, view.body.reason || "");
    check("replies left match the plan limit", view.body.repliesLeft === 1000, String(view.body.repliesLeft));
    check("the WhatsApp plan is shown", view.body.plan?.id === "whatsapp-basic", view.body.plan?.id);

    const plans = await paid("/api/subscriptions");
    const listed = (plans.body.plans || []).map((plan) => plan.id);
    check(
      "the website plan list has no WhatsApp plan",
      listed.length > 0 && listed.every((id) => !String(id).startsWith("whatsapp-")),
      listed.join(",")
    );
    const wrongPlan = await paid("/api/subscriptions", {
      method: "POST",
      body: JSON.stringify({ planId: "whatsapp-basic" }),
    });
    check("a WhatsApp plan cannot be bought as a website plan", wrongPlan.status === 404, `HTTP ${wrongPlan.status}`);
  }

  const afterEnable = await admin("/api/admin/whatsapp");
  const channels = afterEnable.body.channels || [];

  /* ---------- replies stop exactly at the limit ---------- */
  {
    const below = channelOf(channels, "repliesok");
    const at = channelOf(channels, "repliesmax");
    check("below the limit can reply", below?.canReply === true, below?.reason || "");
    check("below the limit has one reply left", below?.repliesLeft === 1, String(below?.repliesLeft));
    check("at the limit cannot reply", at?.canReply === false, String(at?.canReply));
    check("the reply-limit refusal is clear", /reply limit/i.test(at?.reason || ""), at?.reason || "");
  }

  /* ---------- customers stop exactly at the limit ---------- */
  {
    const below = channelOf(channels, "customersok");
    const at = channelOf(channels, "customersmax");
    check("below the customer limit can reply", below?.canReply === true, below?.reason || "");
    check("below the customer limit has one place left", below?.customersLeft === 1, String(below?.customersLeft));
    check("at the customer limit cannot reply", at?.canReply === false, String(at?.canReply));
    check("the customer-limit refusal is clear", /customer limit/i.test(at?.reason || ""), at?.reason || "");
  }

  /* ---------- Enterprise: no fixed limits ---------- */
  {
    const row = channelOf(channels, "unlimited");
    check("Enterprise is not stopped by the counters", row?.canReply === true, row?.reason || "");
    check("Enterprise reports no reply limit", row?.plan?.replyLimit == null, String(row?.plan?.replyLimit));
  }

  /* ---------- expiry stops the channel ---------- */
  {
    const row = channelOf(channels, "lapsed");
    check("the lapsed plan's channel is stopped", row?.status === "stopped", row?.status);
    check("the stop reason says the paid period ended", /paid plan period ended/i.test(row?.stoppedReason || ""), row?.stoppedReason || "");
    check("an expired account cannot reply", row?.canReply === false, String(row?.canReply));
  }

  /* ---------- plan end and reactivation ---------- */
  {
    const ended = await admin(`/api/admin/subscriptions/${ids.planend}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "expired" }),
    });
    check("operator can end the website plan", ended.status === 200, `HTTP ${ended.status} ${ended.body.error || ""}`);
    const stopped = (await admin("/api/admin/whatsapp")).body.channels || [];
    check("ending the plan stops WhatsApp", channelOf(stopped, "planend")?.status === "stopped", channelOf(stopped, "planend")?.status);
    check("a stopped channel cannot reply", channelOf(stopped, "planend")?.canReply === false);

    const active = await admin(`/api/admin/subscriptions/${ids.planend}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "active", reason: "whatsapp foundation test" }),
    });
    check("operator can reactivate the plan", active.status === 200, `HTTP ${active.status}`);
    const restored = (await admin("/api/admin/whatsapp")).body.channels || [];
    check("reactivation restores the channel", channelOf(restored, "planend")?.status === "active", channelOf(restored, "planend")?.status);
    check("the restored channel can reply", channelOf(restored, "planend")?.canReply === true);
  }

  /* ---------- admin deactivate and reactivate ---------- */
  {
    const off = await admin(`/api/admin/users/${ids.manual}`, {
      method: "PATCH",
      body: JSON.stringify({ suspended: true, suspendedReason: "whatsapp foundation test" }),
    });
    check("operator can deactivate the account", off.status === 200, `HTTP ${off.status}`);
    const stopped = (await admin("/api/admin/whatsapp")).body.channels || [];
    check("deactivation stops WhatsApp", channelOf(stopped, "manual")?.status === "stopped", channelOf(stopped, "manual")?.status);

    const on = await admin(`/api/admin/users/${ids.manual}`, {
      method: "PATCH",
      body: JSON.stringify({ suspended: false }),
    });
    check("operator can reactivate the account", on.status === 200, `HTTP ${on.status}`);
    const restored = (await admin("/api/admin/whatsapp")).body.channels || [];
    check("reactivation restores WhatsApp", channelOf(restored, "manual")?.status === "active", channelOf(restored, "manual")?.status);
  }

  /* ---------- operator reset and stop ---------- */
  {
    const reset = await admin(`/api/admin/whatsapp/${ids.repliesmax}/reset-replies`, { method: "POST" });
    check("operator can reset the reply counter", reset.status === 200, `HTTP ${reset.status}`);
    check("the reset counter is zero", reset.body.channel?.repliesUsed === 0, String(reset.body.channel?.repliesUsed));
    check("the account can reply after the reset", reset.body.channel?.canReply === true, reset.body.channel?.reason || "");

    const stop = await admin(`/api/admin/whatsapp/${ids.stopme}/stop`, { method: "POST" });
    check("operator can stop the channel", stop.status === 200 && stop.body.channel?.status === "stopped", `HTTP ${stop.status}`);
    const again = await admin("/api/admin/whatsapp", {
      method: "POST",
      body: JSON.stringify({ userId: ids.stopme, planId: "whatsapp-starter", businessNumber: "+2348033333333" }),
    });
    check("operator can switch the channel on again", again.status === 201 && again.body.channel?.status === "active", `HTTP ${again.status}`);
    check("the new plan is in force", again.body.channel?.plan?.id === "whatsapp-starter", again.body.channel?.plan?.id);
  }
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
} finally {
  await stopServer();
}

console.log(`\n${failures === 0 ? "ALL WHATSAPP FOUNDATION CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
setTimeout(() => process.exit(failures === 0 ? 0 : 1), 200);
