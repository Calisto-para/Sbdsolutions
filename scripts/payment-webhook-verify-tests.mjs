/* Automatic Flutterwave confirmation and manual admin verification.

   What this proves, on a real server process and the real database:
     1. Health reports the webhook as configured when FLUTTERWAVE_WEBHOOK_HASH
        is set (the name the owner uses on Render).
     2. A bad webhook signature is rejected and activates nothing.
     3. A valid webhook signature is checked with the provider, then the
        standard plan / custom agreement is activated with its credits and term.
     4. A replayed webhook and a manual verify after a webhook change nothing.
     5. A manual verify after a webhook and a manual verify of a pending payment
        both work, and never grant twice.
     6. A custom agreement activates beside a live standard plan.
     7. A failed provider status grants nothing.
     8. The preview names the account, action, amount, term and credits.

   Run: node scripts/payment-webhook-verify-tests.mjs
*/

import http from "node:http";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-payment-webhook-${Date.now()}`;
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "payment-webhook-secret-0123456789";
process.env.ADMIN_EMAIL = "webhook-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Webhook Operator";
process.env.ADMIN_EMAILS = "webhook-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";
process.env.PLAN_EXPIRY_INTERVAL_MS = "60000";

const { spawn } = await import("node:child_process");
const fs = (await import("node:fs")).default;

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ids = {};
const refs = {};
const HASH = "test-webhook-hash";
const PAYSTACK_HASH = "test-paystack-webhook-secret";

/* ---------- fake provider verify APIs ---------- */
const verified = {};
const paystackVerified = {};
const mailbox = [];
const fake = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/v3/smtp/email") {
    let raw = "";
    for await (const part of req) raw += String(part);
    try {
      mailbox.push(JSON.parse(raw));
    } catch {
      mailbox.push({ raw });
    }
    res.statusCode = 201;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ messageId: `mail-${mailbox.length}` }));
    return;
  }
  if (url.pathname.startsWith("/transaction/verify/")) {
    const reference = decodeURIComponent(url.pathname.split("/").pop() || "");
    const record = paystackVerified[reference];
    res.setHeader("content-type", "application/json");
    if (!record) {
      res.statusCode = 404;
      res.end(JSON.stringify({ status: false, message: "No transaction" }));
      return;
    }
    res.end(
      JSON.stringify({
        status: true,
        data: {
          status: record.status,
          amount: Math.round(record.amount * 100),
          currency: "USD",
          reference,
          authorization: { authorization_code: "AUTH-test" },
        },
      })
    );
    return;
  }
  const txRef = url.searchParams.get("tx_ref") || "";
  const record = verified[txRef];
  res.setHeader("content-type", "application/json");
  if (!record) {
    res.statusCode = 404;
    res.end(JSON.stringify({ status: "error", message: "No transaction" }));
    return;
  }
  res.end(
    JSON.stringify({
      status: "success",
      data: {
        id: record.id,
        tx_ref: txRef,
        status: record.status,
        amount: record.amount,
        currency: record.currency,
      },
    })
  );
});
await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
const fakePort = fake.address().port;

process.env.PORT = process.env.PORT || "3171";
process.env.FLUTTERWAVE_SECRET_KEY = "FLWSECK-test";
process.env.FLUTTERWAVE_PUBLIC_KEY = "FLWPUBK-test";
process.env.FLUTTERWAVE_WEBHOOK_HASH = HASH;
process.env.FLUTTERWAVE_API_URL = `http://127.0.0.1:${fakePort}`;
process.env.PAYSTACK_SECRET_KEY = "sk_test_paystack";
process.env.PAYSTACK_WEBHOOK_SECRET = PAYSTACK_HASH;
process.env.PAYSTACK_API_URL = `http://127.0.0.1:${fakePort}`;
process.env.BREVO_API_KEY = "xkeysib-test";
process.env.BREVO_API_URL = `http://127.0.0.1:${fakePort}/v3/smtp/email`;
process.env.EMAIL_PROVIDER = "brevo";
process.env.MAIL_FROM = "SBD Solutions <hello@sbd.test>";
process.env.MAIL_REPLY_TO = "";
const BASE = `http://127.0.0.1:${process.env.PORT}`;
const WEBHOOK = `${BASE}/api/webhooks/flutterwave`;

const applySchema = async (query) => {
  const schema = fs.readFileSync("server/schema.sql", "utf8");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }
};

async function seed(query, one) {
  await applySchema(query);

  const user = async (key, name) => {
    const passwordHash = await bcrypt.hash("CustomerPass123", 4);
    const row = await one(
      `insert into users (full_name, business_name, email, password_hash, email_verified_at, role)
       values ($1,$2,$3,$4,now(),'customer') returning *`,
      [name, `${name} Ltd`, `${key}@webhook.test`, passwordHash]
    );
    ids[key] = row.id;
    return row;
  };

  const payment = async (key, userId, fields) => {
    const row = await one(
      `insert into payments
         (user_id, plan_id, amount, currency, status, method, description, reference, kind,
          payment_currency, local_amount, credit_amount, target_plan_id)
       values ($1,$2,$3,'USD','pending',$4,$5,$6,$7,'USD',$3,$8,$9)
       returning *`,
      [
        userId,
        fields.planId,
        fields.amount,
        fields.method || "flutterwave",
        fields.description || "Test payment",
        fields.reference,
        fields.kind || "plan",
        fields.creditAmount ?? null,
        fields.targetPlanId ?? null,
      ]
    );
    ids[`${key}Payment`] = row.id;
    refs[key] = fields.reference;
    verified[fields.reference] = {
      status: fields.providerStatus || "successful",
      amount: fields.amount,
      currency: "USD",
      id: `flw-${key}-${Date.now()}`,
    };
    return row;
  };

  /* 1. standard plan, paid by webhook only. */
  await user("standard", "Standard Buyer");
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled) values ($1,'starter','unpaid',false)`,
    [ids.standard]
  );
  await payment("standard", ids.standard, {
    planId: "professional",
    amount: 35,
    reference: "SBD-WH-STANDARD",
    kind: "plan",
  });

  /* 2. custom agreement, verified by the operator. */
  await user("custom", "Custom Buyer");
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled) values ($1,'starter','unpaid',false)`,
    [ids.custom]
  );
  {
    const req = await one(
      `insert into custom_requests (user_id, kind, title, email, requirements, status)
       values ($1,'subscription','Webhook custom agreement','custom@webhook.test','Agreement','approved') returning *`,
      [ids.custom]
    );
    const pay = await payment("custom", ids.custom, {
      planId: "custom",
      amount: 120,
      reference: "SBD-WH-CUSTOM",
      kind: "custom",
    });
    const offer = await one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, credits, customer_limit, website_limit,
          assistant_limit, staff_allowance, included_features, status, payment_id, responded_at, term_days)
       values ($1,'Webhook Custom Plan',120,'USD','monthly',4000,20,2,3,4,'Priority support','accepted',$2,now(),30)
       returning *`,
      [req.id, pay.id]
    );
    ids.customOffer = offer.id;
  }

  /* 3. a live standard plan, then a custom agreement paid by webhook. */
  await user("both", "Both Buyer");
  await query(
    `insert into payments (user_id, plan_id, amount, currency, status, method, kind, reference, verified_at)
     values ($1,'professional',35,'USD','paid','card','plan','SBD-WH-BOTH-BASE', now())`,
    [ids.both]
  );
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
     values ($1,'professional','active',true, now() + interval '20 days')`,
    [ids.both]
  );
  {
    const req = await one(
      `insert into custom_requests (user_id, kind, title, email, requirements, status)
       values ($1,'subscription','Webhook add-on','both@webhook.test','Agreement','approved') returning *`,
      [ids.both]
    );
    const pay = await payment("both", ids.both, {
      planId: "custom",
      amount: 90,
      reference: "SBD-WH-BOTH-CUSTOM",
      kind: "custom",
    });
    const offer = await one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, credits, customer_limit, website_limit,
          assistant_limit, staff_allowance, included_features, status, payment_id, responded_at, term_days)
       values ($1,'Webhook Add-On',90,'USD','monthly',2500,20,2,2,2,'Dedicated onboarding','accepted',$2,now(),15)
       returning *`,
      [req.id, pay.id]
    );
    ids.bothOffer = offer.id;
  }

  /* 4. a Paystack payment, if that path is configured. */
  await user("paystack", "Paystack Buyer");
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled) values ($1,'starter','unpaid',false)`,
    [ids.paystack]
  );
  {
    const pay = await payment("paystack", ids.paystack, {
      planId: "business",
      amount: 65,
      reference: "SBD-PS-BUSINESS",
      kind: "plan",
      method: "paystack",
    });
    paystackVerified[pay.reference] = { status: "success", amount: 65 };
  }

  /* 5. a one-day engagement that starts on a chosen future date. */
  await user("engagement", "Engagement Buyer");
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled) values ($1,'starter','unpaid',false)`,
    [ids.engagement]
  );
  {
    const req = await one(
      `insert into custom_requests (user_id, kind, title, email, requirements, status)
       values ($1,'service','One-day engagement','engagement@webhook.test','One day of work','approved') returning *`,
      [ids.engagement]
    );
    const pay = await payment("engagement", ids.engagement, {
      planId: "custom",
      amount: 40,
      reference: "SBD-WH-ENGAGEMENT",
      kind: "custom",
    });
    const offer = await one(
      `insert into custom_offers
         (request_id, name, price, currency, billing_period, credits, customer_limit, website_limit,
          assistant_limit, staff_allowance, included_features, status, payment_id, responded_at,
          term_days, starts_on, expires_at)
       values ($1,'One Day Plan',40,'USD','one-off',500,10,1,1,1,'One day delivery','accepted',$2,now(),
               1,'2027-03-01','2027-04-01T23:59:59Z')
       returning *`,
      [req.id, pay.id]
    );
    ids.engagementOffer = offer.id;
  }

  /* 6. a customer who will submit a custom request and a support ticket. */
  await user("requester", "Requesting Customer");
  /* Support is a paid service. This fixture needs a live plan so the support
     ticket and its operator alert can be exercised. */
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
     values ($1,'starter','active',true, now() + interval '30 days')`,
    [ids.requester]
  );
  await query(
    `insert into payments (user_id, plan_id, amount, currency, status, method, kind, reference, verified_at)
     values ($1,'starter',15,'USD','paid','card','plan','SBD-WH-REQUESTER', now())`,
    [ids.requester]
  );

  /* 7. the provider says the payment failed. */
  await user("failed", "Failed Buyer");
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled) values ($1,'starter','unpaid',false)`,
    [ids.failed]
  );
  await payment("failed", ids.failed, {
    planId: "business",
    amount: 65,
    reference: "SBD-WH-FAILED",
    kind: "plan",
    providerStatus: "failed",
  });
}

/* ---------- server process ---------- */
let child = null;
async function startServer() {
  child = spawn(process.execPath, ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (part) => { log += String(part); });
  child.stderr.on("data", (part) => { log += String(part); });
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) {
        const health = await response.json();
        /* The web port answers before the schema and boot repairs finish. Wait
           for the database, or the first admin call races it and gets 503. */
        if (health.dbReady) return { log, health };
      }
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
      body = { text };
    }
    return { status: response.status, body };
  };
}

async function webhook(reference, { hash = HASH, event = "charge.completed" } = {}) {
  return fetch(WEBHOOK, {
    method: "POST",
    headers: { "content-type": "application/json", "verif-hash": hash },
    body: JSON.stringify({
      event,
      data: { tx_ref: reference, status: "successful", id: `flw-event-${reference}` },
    }),
  });
}

try {
  let { query, one, closeDb } = await import("../server/db.js");
  await seed(query, one);
  await closeDb();

  const { health } = await startServer();
  const admin = session();
  const login = await admin("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  check("operator signs in", login.status === 200, `${login.status}`);

  /* ---------- 1. the health flag follows FLUTTERWAVE_WEBHOOK_HASH ---------- */
  check("health reports the Flutterwave webhook as configured", health?.paymentWebhooks?.flutterwave === true);
  check("health still reports the online provider", health?.paymentMethods?.provider === "flutterwave", health?.paymentMethods?.provider);

  /* ---------- 2. a bad signature is rejected ---------- */
  {
    const response = await webhook("SBD-WH-STANDARD", { hash: "wrong-hash" });
    check("a bad signature is rejected with 401", response.status === 401, `${response.status}`);
    const preview = await admin(`/api/admin/payments/${ids.standardPayment}/preview`);
    check("a rejected signature leaves the invoice pending", preview.body.status === "pending", preview.body.status);
  }

  /* ---------- 3. a valid webhook activates the standard plan ---------- */
  {
    const response = await webhook("SBD-WH-STANDARD");
    check("a valid webhook is accepted", response.status === 200, `${response.status}`);
    let preview = null;
    for (let i = 0; i < 40; i += 1) {
      preview = await admin(`/api/admin/payments/${ids.standardPayment}/preview`);
      if (preview.body.status === "paid") break;
      await sleep(250);
    }
    check("the webhook marked the invoice paid", preview?.body?.status === "paid", preview?.body?.status);
    check("the preview names the standard plan action", /standard plan/i.test(preview?.body?.action || ""), preview?.body?.action);
    check("the preview names the account", preview?.body?.account?.email === "standard@webhook.test", preview?.body?.account?.email);
    check("the preview reports the amount", preview?.body?.amount === 35, `${preview?.body?.amount}`);
    check("the preview reports the term end", Boolean(preview?.body?.term?.endsAt), JSON.stringify(preview?.body?.term));

    const again = await webhook("SBD-WH-STANDARD");
    check("a replayed valid webhook is accepted without error", again.status === 200, `${again.status}`);
    const manual = await admin(`/api/admin/payments/${ids.standardPayment}/verify`, { method: "POST" });
    check(
      "a manual verify after the webhook reports no second grant",
      manual.status === 200 && /already verified|up to date/i.test(manual.body.message || ""),
      manual.body.message
    );
  }

  /* ---------- 3b. the operator is told once about the real payment ---------- */
  {
    await sleep(400);
    const rows = (await admin("/api/notifications?limit=100")).body.notifications || [];
    const alerts = rows.filter((row) => row.title === "Payment received");
    check("the operator has one in-app payment alert after a webhook, a replay and a manual verify", alerts.length === 1, `${alerts.length}`);
    const mail = mailbox.filter(
      (message) =>
        /^Payment received/i.test(message.subject || "") &&
        (message.to || []).some((entry) => entry.email === process.env.ADMIN_EMAIL)
    );
    check("the operator received exactly one payment email", mail.length === 1, `${mail.length}`);
    const mailHealth = await (await fetch(`${BASE}/api/health`)).json();
    check(
      "health records the successful admin email",
      Boolean(mailHealth.mailStatus?.lastSuccessAt) && mailHealth.mailStatus.lastSuccessProvider === "brevo",
      JSON.stringify(mailHealth.mailStatus)
    );
    const feed = (await admin("/api/admin/notifications")).body.notifications || [];
    check(
      "the admin notification page lists the payment once",
      feed.filter((item) => item.title === "Payment received" && /SBD-WH-STANDARD/.test(item.detail || "")).length === 1,
      `${feed.filter((item) => item.title === "Payment received" && /SBD-WH-STANDARD/.test(item.detail || "")).length}`
    );
  }

  /* ---------- 3c. the Paystack webhook path, when configured ---------- */
  {
    const body = JSON.stringify({ event: "charge.success", data: { reference: "SBD-PS-BUSINESS" } });
    const bad = await fetch(`${BASE}/api/webhooks/paystack`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-paystack-signature": "00" },
      body,
    });
    check("a bad Paystack signature is rejected with 401", bad.status === 401, `${bad.status}`);

    const signature = crypto.createHmac("sha512", PAYSTACK_HASH).update(body).digest("hex");
    const good = await fetch(`${BASE}/api/webhooks/paystack`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-paystack-signature": signature },
      body,
    });
    check("a valid Paystack webhook is accepted", good.status === 200, `${good.status}`);
    let preview = null;
    for (let i = 0; i < 40; i += 1) {
      preview = await admin(`/api/admin/payments/${ids.paystackPayment}/preview`);
      if (preview.body.status === "paid") break;
      await sleep(250);
    }
    check("the Paystack webhook marked its invoice paid", preview?.body?.status === "paid", preview?.body?.status);
  }

  /* ---------- 3d. a customer request and a support ticket alert the operator ---------- */
  const customer = session();
  {
    const loginCustomer = await customer("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "requester@webhook.test", password: "CustomerPass123" }),
    });
    check("the requesting customer signs in", loginCustomer.status === 200, `${loginCustomer.status}`);

    const request = await customer("/api/custom-requests", {
      method: "POST",
      body: JSON.stringify({
        kind: "subscription",
        product: "Website chatbot",
        title: "Need a custom plan for our team",
        email: "requester@webhook.test",
        requirements: "We need a custom plan with ten seats and 5000 credits for our support team.",
        employeeCount: 10,
      }),
    });
    check("the customer creates a custom request", request.status === 201, `${request.status} ${request.body.error || ""}`);
    await sleep(300);
    let rows = (await admin("/api/notifications?limit=100")).body.notifications || [];
    check(
      "the operator has one in-app custom request alert",
      rows.filter((row) => row.title === "New custom plan request").length === 1,
      `${rows.filter((row) => row.title === "New custom plan request").length}`
    );
    const requestMail = mailbox.filter((message) => /New custom plan request/i.test(message.subject || ""));
    check("the operator received the custom request email", requestMail.length === 1, `${requestMail.length}`);
    const feed = (await admin("/api/admin/notifications")).body.notifications || [];
    check(
      "the admin notification page lists the custom request",
      feed.filter((item) => item.title === "New custom plan request" && /Need a custom plan for our team/.test(item.detail || "")).length === 1,
      `${feed.filter((item) => item.title === "New custom plan request" && /Need a custom plan for our team/.test(item.detail || "")).length}`
    );

    const ticket = await customer("/api/support", {
      method: "POST",
      body: JSON.stringify({ subject: "Cannot connect my chatbot", message: "The chatbot widget is not loading on my website today." }),
    });
    check("the customer opens a support ticket", ticket.status === 201, `${ticket.status} ${ticket.body.error || ""}`);
    await sleep(300);
    rows = (await admin("/api/notifications?limit=100")).body.notifications || [];
    check(
      "the operator has an in-app support alert",
      rows.some((row) => /Support ticket: Cannot connect my chatbot/.test(row.title || "")),
      `${rows.filter((row) => /Support ticket/.test(row.title || "")).length}`
    );
    const supportMail = mailbox.filter((message) => /Support ticket: Cannot connect my chatbot/.test(message.subject || ""));
    check("the operator received the support ticket email", supportMail.length === 1, `${supportMail.length}`);
  }

  /* ---------- 3e. a one-day engagement uses the chosen start date ---------- */
  {
    const preview = await admin(`/api/admin/payments/${ids.engagementPayment}/preview`);
    check(
      "the one-day preview starts on the chosen date and lasts one day",
      preview.body.term?.days === 1 &&
        String(preview.body.term?.startsAt).startsWith("2027-03-01") &&
        String(preview.body.term?.endsAt).startsWith("2027-03-02"),
      JSON.stringify(preview.body.term)
    );
    const verify = await admin(`/api/admin/payments/${ids.engagementPayment}/verify`, { method: "POST" });
    check("the one-day engagement is verified", verify.status === 200, `${verify.status} ${verify.body.error || ""}`);
  }

  /* ---------- 4. manual verify of a pending custom agreement ---------- */
  {
    const preview = await admin(`/api/admin/payments/${ids.customPayment}/preview`);
    check("the custom preview names the agreement", preview.body.planName === "Webhook Custom Plan", preview.body.planName);
    check("the custom preview reports the credits", preview.body.creditsToGrant === 4000, `${preview.body.creditsToGrant}`);
    check(
      "the custom preview reports its own term",
      preview.body.term?.days === 30 && Boolean(preview.body.term?.endsAt),
      JSON.stringify(preview.body.term)
    );
    const verify = await admin(`/api/admin/payments/${ids.customPayment}/verify`, { method: "POST" });
    check("manual verify activates the custom agreement", verify.status === 200, `${verify.status} ${verify.body.error || ""}`);
    const again = await admin(`/api/admin/payments/${ids.customPayment}/verify`, { method: "POST" });
    check(
      "a repeated manual verify grants nothing again",
      again.status === 200 && /already verified|up to date/i.test(again.body.message || ""),
      again.body.message
    );
    const late = await webhook("SBD-WH-CUSTOM");
    check("a webhook after a manual verify is accepted", late.status === 200, `${late.status}`);
  }

  /* ---------- 5. a webhook custom agreement beside a live standard plan ---------- */
  {
    const response = await webhook("SBD-WH-BOTH-CUSTOM");
    check("the add-on webhook is accepted", response.status === 200, `${response.status}`);
    let preview = null;
    for (let i = 0; i < 40; i += 1) {
      preview = await admin(`/api/admin/payments/${ids.bothPayment}/preview`);
      if (preview.body.status === "paid") break;
      await sleep(250);
    }
    check("the add-on invoice is paid", preview?.body?.status === "paid", preview?.body?.status);
    check(
      "the add-on runs beside the live standard plan",
      preview?.body?.currentState?.planId === "professional" &&
        preview?.body?.currentState?.liveAgreements?.some((item) => item.name === "Webhook Add-On"),
      JSON.stringify(preview?.body?.currentState)
    );
    const manual = await admin(`/api/admin/payments/${ids.bothPayment}/verify`, { method: "POST" });
    check(
      "a manual verify after the add-on webhook adds nothing",
      manual.status === 200 && /already verified|up to date/i.test(manual.body.message || ""),
      manual.body.message
    );
  }

  /* ---------- 6. a failed provider status grants nothing ---------- */
  {
    const response = await webhook("SBD-WH-FAILED");
    check("a failed payment webhook is accepted but changes nothing", response.status === 200, `${response.status}`);
    await sleep(800);
    const preview = await admin(`/api/admin/payments/${ids.failedPayment}/preview`);
    check("the failed payment is still pending", preview.body.status === "pending", preview.body.status);
    const list = await admin("/api/admin/payments?status=paid");
    check(
      "the failed payment is not in the verified list",
      !(list.body.payments || []).some((item) => item.id === ids.failedPayment)
    );
  }

  await stopServer();

  /* A restart must not erase the proof that mail works. */
  await startServer();
  const restarted = await (await fetch(`${BASE}/api/health`)).json();
  check(
    "health keeps the last mail success after a restart",
    Boolean(restarted.mailStatus?.lastSuccessAt) && restarted.mailStatus.lastSuccessProvider === "brevo",
    JSON.stringify(restarted.mailStatus)
  );
  await stopServer();
  await new Promise((resolve) => fake.close(resolve));

  /* ---------- database truth after every path ---------- */
  ({ query, one, closeDb } = await import("../server/db.js"));

  const standardSub = await one("select * from subscriptions where user_id = $1", [ids.standard]);
  check("the standard plan is active", standardSub.plan_id === "professional" && standardSub.status === "active", `${standardSub.plan_id} ${standardSub.status}`);
  check("the standard plan has a real term", new Date(standardSub.current_period_end) > new Date(Date.now() + 25 * 24 * 60 * 60 * 1000));
  const standardPay = await one("select * from payments where id = $1", [ids.standardPayment]);
  check("the standard invoice records its provider", standardPay.status === "paid" && standardPay.provider === "flutterwave", `${standardPay.status} ${standardPay.provider}`);
  check("the standard credits are granted once", Number(standardSub.monthly_credits_used || 0) === 0);

  const customSub = await one("select * from subscriptions where user_id = $1", [ids.custom]);
  const customOffer = await one("select * from custom_offers where id = $1", [ids.customOffer]);
  check("the custom agreement is paid", customOffer.status === "paid");
  check("the custom plan is in force", String(customSub?.plan_id || "").startsWith("custom-") && customSub?.status === "active", `${customSub?.plan_id} ${customSub?.status}`);
  check("the custom plan carries the agreed credit allowance once", Number(customSub?.plan_id ? (await one("select credit_limit from plans where id = $1", [customSub.plan_id]))?.credit_limit : 0) === 4000);
  check("the custom term starts now and ends in 30 days", Math.abs(new Date(customOffer.term_ends_at) - new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)) < 120000);

  const engagementOffer = await one("select * from custom_offers where id = $1", [ids.engagementOffer]);
  const engagementSub = await one("select * from subscriptions where user_id = $1", [ids.engagement]);
  check(
    "the one-day agreement ends exactly one day after the chosen start",
    new Date(engagementOffer.term_ends_at).toISOString() === "2027-03-02T00:00:00.000Z",
    new Date(engagementOffer.term_ends_at).toISOString()
  );
  check(
    "the stored start date is the one the operator chose",
    new Date(engagementOffer.starts_on).toISOString().slice(0, 10) === "2027-03-01",
    String(engagementOffer.starts_on)
  );
  check("the one-day agreement is in force", engagementSub.status === "active", engagementSub.status);

  const events = await query("select key from notification_events");
  check("the payment event is recorded once", events.filter((row) => row.key === `payment:${ids.standardPayment}`).length === 1);
  check("the custom request event is recorded once", events.filter((row) => /^custom-request:/.test(row.key)).length === 1);
  check("the support ticket event is recorded once", events.filter((row) => /^support-ticket:/.test(row.key)).length === 1);
  const adminRows = await query("select title from notifications where user_id = (select id from users where role = 'admin' limit 1)");
  const paymentEvents = events.filter((row) => /^payment:/.test(row.key)).length;
  check(
    "each paid invoice has exactly one admin notification row",
    adminRows.filter((row) => row.title === "Payment received").length === paymentEvents,
    `${adminRows.filter((row) => row.title === "Payment received").length} rows for ${paymentEvents} paid invoices`
  );

  const bothSub = await one("select * from subscriptions where user_id = $1", [ids.both]);
  const bothOffer = await one("select * from custom_offers where id = $1", [ids.bothOffer]);
  check("the live standard plan was not replaced", bothSub.plan_id === "professional" && bothSub.status === "active", `${bothSub.plan_id} ${bothSub.status}`);
  check("the add-on agreement is live beside it", bothOffer.status === "paid" && bothOffer.ended_at == null && new Date(bothOffer.term_ends_at) > new Date());
  check("the add-on grant is in the balance once", Number(bothSub.bonus_credits) === 2500, `${bothSub.bonus_credits}`);

  const paystackSub = await one("select * from subscriptions where user_id = $1", [ids.paystack]);
  check(
    "the Paystack webhook activated the business plan",
    paystackSub?.plan_id === "business" && paystackSub?.status === "active",
    `${paystackSub?.plan_id} ${paystackSub?.status}`
  );

  const failedSub = await one("select * from subscriptions where user_id = $1", [ids.failed]);
  const failedPay = await one("select * from payments where id = $1", [ids.failedPayment]);
  check(
    "a failed payment grants no plan",
    failedPay.status === "pending" && (!failedSub || (failedSub.plan_id === "starter" && failedSub.status === "unpaid")),
    `${failedPay.status} ${failedSub?.plan_id || "no row"} ${failedSub?.status || ""}`
  );

  await closeDb();
} catch (error) {
  console.error(error);
  failures += 1;
  await stopServer().catch(() => {});
  try {
    fake.close();
  } catch {
    /* already closed */
  }
}

console.log(`\n${failures === 0 ? "all payment webhook and manual verify checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
