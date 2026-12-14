/* Admin notification settings and per-admin delivery.

   Two phases so nothing depends on a previous database:
   A. HTTP API (child process): defaults are all on, a setting saves, reads back
      after a fresh request, and belongs to one admin only.
   B. Send path (this process, throwaway database): with Firebase and mail
      stubbed, an admin with push on gets the push, an admin with it off gets
      no push attempt and no email, a second admin keeps receiving, and a
      customer notification still sends push and email.

   Real delivery to a phone needs real Firebase keys and an admin sign-in on a
   device that allowed notifications. This script does not claim that.
*/
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

if (process.argv.includes("--api")) {
  await runApiPhase();
} else {
  await runMain();
}

async function migrate() {
  const { query, closeDb } = await import("../server/db.js");
  const schema = fs.readFileSync("server/schema.sql", "utf8");
  for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
    await query(statement);
  }
  await closeDb();
}

async function runApiPhase() {
  const bcrypt = (await import("bcryptjs")).default;
  const { one, query, closeDb } = await import("../server/db.js");
  await migrate();
  const password = "Str0ngPass!23";
  const hash = await bcrypt.hash(password, 10);
  const stamp = Date.now();
  const adminEmail = process.env.ADMIN_EMAIL;
  const secondEmail = `second-admin-${stamp}@example.com`;
  /* Create the first admin before boot as well, so the test does not race the
     background operator-account seed. */
  await one(
    `insert into users (full_name, email, password_hash, role, email_verified_at)
     values ('Settings Operator', $1, $2, 'admin', now())
     on conflict (email) do nothing`,
    [adminEmail, await bcrypt.hash(process.env.ADMIN_PASSWORD, 10)]
  );
  await one(
    `insert into users (full_name, email, password_hash, role, email_verified_at)
     values ('Second Admin', $1, $2, 'admin', now())
     on conflict (email) do nothing`,
    [secondEmail, hash]
  );
  const customerEmail = `settings-customer-${stamp}@example.com`;
  await one(
    `insert into users (full_name, email, password_hash, role, email_verified_at)
     values ('Settings Customer', $1, $2, 'client', now())
     on conflict (email) do nothing`,
    [customerEmail, hash]
  );
  await closeDb();

  const base = `http://127.0.0.1:${process.env.PORT}`;
  let child = null;
  let failures = 0;
  const check = (label, condition, detail = "") => {
    console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
    if (!condition) failures += 1;
  };
  const session = () => {
    let cookie = "";
    return async (url, options = {}) => {
      const res = await fetch(base + url, {
        ...options,
        headers: {
          ...(options.body ? { "content-type": "application/json" } : {}),
          ...(cookie ? { cookie } : {}),
          ...(options.headers || {}),
        },
      });
      const set = res.headers.getSetCookie?.() || [];
      if (set.length) cookie = set.map((entry) => entry.split(";")[0]).join("; ");
      const text = await res.text();
      let body = {};
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text };
      }
      return { status: res.status, body };
    };
  };

  try {
    child = spawn(process.execPath, ["server/index.js"], {
      cwd: process.cwd(),
      env: { ...process.env },
      stdio: "ignore",
    });
    for (let i = 0; i < 120; i += 1) {
      try {
        const probe = await fetch(`${base}/api/health`);
        const body = await probe.json();
        if (body.dbReady) break;
      } catch {
        /* starting */
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    const admin = session();
    const second = session();
    const customer = session();
    await admin("/api/auth/login", { method: "POST", body: JSON.stringify({ email: adminEmail, password: process.env.ADMIN_PASSWORD }) });
    await second("/api/auth/login", { method: "POST", body: JSON.stringify({ email: secondEmail, password }) });
    await customer("/api/auth/login", { method: "POST", body: JSON.stringify({ email: customerEmail, password }) });

    const initial = await admin("/api/admin/notification-settings");
    const types = initial.body.types || [];
    const settings = initial.body.settings || {};
    const expected = [
      "payment_received",
      "payment_pending",
      "custom_request",
      "support_request",
      "plan_ending",
      "plan_ended",
      "sync_failed",
      "signup",
    ];
    check(
      "settings list all eight alert types",
      expected.every((key) => types.some((type) => type.key === key)),
      types.map((type) => type.key).join(",")
    );
    check(
      "settings default to on for push, in-app and email",
      expected.every((key) =>
        ["push", "inApp", "email"].every((channel) => settings[key]?.[channel] === true)
      ),
      JSON.stringify(settings.support_request || {})
    );

    const saved = await admin("/api/admin/notification-settings", {
      method: "PATCH",
      body: JSON.stringify({ support_request: { email: false } }),
    });
    check("a setting saves", saved.status === 200 && saved.body.settings?.support_request?.email === false, `HTTP ${saved.status}`);
    check("the save message is plain and names the time", /saved at/i.test(String(saved.body.message || "")), saved.body.message || "");

    const readBack = await admin("/api/admin/notification-settings");
    check(
      "the saved setting reads back",
      readBack.body.settings?.support_request?.email === false &&
        readBack.body.settings?.support_request?.push === true
    );

    const isolated = await second("/api/admin/notification-settings");
    check(
      "another admin still has email on for that type",
      isolated.body.settings?.support_request?.email === true,
      JSON.stringify(isolated.body.settings?.support_request || {})
    );

    const forbidden = await customer("/api/admin/notification-settings");
    check("a customer cannot read admin settings", forbidden.status === 404 || forbidden.status === 403, `HTTP ${forbidden.status}`);

    const reloaded = await session()("/api/admin/notification-settings");
    check("settings need a signed-in admin", [401, 403, 404].includes(reloaded.status), `HTTP ${reloaded.status}`);
  } catch (error) {
    console.log("FAIL API harness —", error.message);
    failures += 1;
  } finally {
    if (child) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 4000))]);
    }
  }
  console.log(failures === 0 ? "ALL ADMIN SETTINGS API CHECKS PASSED" : `${failures} API FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

async function runMain() {
  const apiDb = `/tmp/sbd-admin-settings-api-${Date.now()}`;
  const api = spawn(process.execPath, [path.resolve(process.argv[1]), "--api"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PGLITE_DIR: apiDb,
      PORT: "3191",
      NODE_ENV: "development",
      SESSION_SECRET: "admin-settings-api-secret-0123456789",
      ADMIN_EMAIL: "settings-operator@example.com",
      ADMIN_PASSWORD: "OperatorPass123",
      ADMIN_NAME: "Settings Operator",
      ADMIN_EMAILS: "settings-operator@example.com",
      WEBSITE_SYNC_SCHEDULER: "false",
      BREVO_API_KEY: "",
      RESEND_API_KEY: "",
      SMTP_HOST: "",
    },
    stdio: "inherit",
  });
  const apiCode = await new Promise((resolve) => api.once("exit", resolve));

  /* ---------- Phase B: send path ---------- */
  const dbDir = `/tmp/sbd-admin-settings-send-${Date.now()}`;
  process.env.PGLITE_DIR = dbDir;
  process.env.NODE_ENV = "development";
  process.env.APP_URL = "http://127.0.0.1:3192";
  process.env.ADMIN_EMAILS = "";
  process.env.BREVO_API_KEY = "";
  process.env.RESEND_API_KEY = "";
  process.env.SMTP_HOST = "";
  process.env.FIREBASE_PROJECT_ID = "sbd-admin-test";
  process.env.FIREBASE_CLIENT_EMAIL = "admin-test@sbd-admin-test.iam.gserviceaccount.com";
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.FIREBASE_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" });
  process.env.FIREBASE_API_KEY = "fake-web-api-key";
  process.env.FIREBASE_APP_ID = "1:1234567890:web:abcdef123456";
  process.env.FIREBASE_MESSAGING_SENDER_ID = "1234567890";
  process.env.FIREBASE_VAPID_KEY = "fake-vapid-key";

  await migrate();
  const { one, query, closeDb } = await import("../server/db.js");
  const notify = await import("../server/notify.js");
  const reports = await import("../server/reports.js");

  let failures = apiCode === 0 ? 0 : 1;
  const check = (label, condition, detail = "") => {
    console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
    if (!condition) failures += 1;
  };

  const stamp = Date.now();
  const adminOn = await one(
    `insert into users (full_name, email, password_hash, role, email_verified_at)
     values ('Admin On', $1, 'x', 'admin', now()) returning id`,
    [`admin-on-${stamp}@example.com`]
  );
  const adminOff = await one(
    `insert into users (full_name, email, password_hash, role, email_verified_at)
     values ('Admin Off', $1, 'x', 'admin', now()) returning id`,
    [`admin-off-${stamp}@example.com`]
  );
  const customer = await one(
    `insert into users (full_name, email, password_hash, role, email_verified_at)
     values ('Customer', $1, 'x', 'client', now()) returning id`,
    [`customer-${stamp}@example.com`]
  );
  const tokens = {
    on: `token-on-${stamp}-aaaaaaaaaaaaaaaaaaaaaa`,
    off: `token-off-${stamp}-bbbbbbbbbbbbbbbbbbbbbb`,
    customer: `token-customer-${stamp}-cccccccccccccccccc`,
  };
  for (const [userId, token] of [
    [adminOn.id, tokens.on],
    [adminOff.id, tokens.off],
    [customer.id, tokens.customer],
  ]) {
    await one(
      "insert into push_devices (user_id, token, label, platform) values ($1, $2, 'Test device', 'web')",
      [userId, token]
    );
  }

  /* Admin Off turns off push and email for support requests; everything else
     stays on. */
  await notify.saveAdminNotificationSettings(adminOff.id, {
    support_request: { push: false, email: false, inApp: false },
  });

  const realFetch = globalThis.fetch;
  const fcmTokens = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.includes("oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({ access_token: "test-access-token", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (target.includes("fcm.googleapis.com")) {
      const payload = JSON.parse(options.body || "{}");
      const token = payload?.message?.token || "";
      fcmTokens.push(token);
      return new Response(JSON.stringify({ name: `projects/sbd-admin-test/messages/${fcmTokens.length}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(url, options);
  };

  try {
    await notify.notifyAdministrators({
      key: `test-support-on-off-${stamp}`,
      kind: "support_ticket",
      alertType: "support_request",
      title: "Support ticket: test",
      body: "A customer asked for a human.",
      emailSubject: "Support ticket: test",
      emailText: "A customer asked for a human.",
      pushBody: "Support ticket: test",
    });

    const rows = await query(
      `select u.email, n.push_status, n.email_status
         from notifications n join users u on u.id = n.user_id
        where n.dedupe_key = $1`,
      [`admin-event:test-support-on-off-${stamp}`]
    );
    const rowOn = rows.find((row) => row.email.startsWith("admin-on-"));
    const rowOff = rows.find((row) => row.email.startsWith("admin-off-"));
    check("admin with push on gets a push attempt", rowOn?.push_status === "sent", rowOn?.push_status || "missing");
    check("admin with email on gets an email attempt", rowOn?.email_status === "failed" || rowOn?.email_status === "sent", rowOn?.email_status || "missing");
    check("admin with push off gets no push", rowOff?.push_status === "skipped", rowOff?.push_status || "missing");
    check("admin with email off gets no email", rowOff?.email_status === "skipped", rowOff?.email_status || "missing");
    check("FCM received the admin-on token", fcmTokens.includes(tokens.on), fcmTokens.join(","));
    check("FCM never received the admin-off token", !fcmTokens.includes(tokens.off));

    const eventsOn = await query("select status from push_events where user_id = $1", [adminOn.id]);
    const eventsOff = await query("select status from push_events where user_id = $1", [adminOff.id]);
    check("push event recorded for admin with push on", eventsOn.length === 1 && eventsOn[0].status === "accepted", eventsOn[0]?.status || "none");
    check("no push event recorded for admin with push off", eventsOff.length === 0, `${eventsOff.length}`);

    /* In-app feed respects the same setting. */
    await one(
      `insert into support_tickets (user_id, subject, status) values ($1, 'Feed ticket', 'open')`,
      [customer.id]
    );
    const feedOn = await reports.notificationFeed(adminOn.id);
    const feedOff = await reports.notificationFeed(adminOff.id);
    check("admin-on sees the support ticket in the bell feed", feedOn.some((item) => item.type === "support_ticket"));
    check("admin-off does not see it in the bell feed", !feedOff.some((item) => item.type === "support_ticket"));

    /* Customer push and email are unaffected by the admin settings. */
    fcmTokens.length = 0;
    const customerResult = await notify.createNotification({
      userId: customer.id,
      kind: "human_request",
      title: "A customer is waiting for a person",
      body: "Reply in the inbox.",
      link: "/dashboard?tab=live",
      dedupeKey: `customer-push-${stamp}`,
      emailTo: `customer-${stamp}@example.com`,
      emailSubject: "Customer alert",
      emailText: "Customer email body",
      pushBody: "A customer is waiting.",
    });
    check("customer push still sends", customerResult.pushStatus === "sent", customerResult.pushStatus);
    check("customer email still attempts", customerResult.emailStatus === "failed" || customerResult.emailStatus === "sent", customerResult.emailStatus);
    check("FCM received the customer token", fcmTokens.includes(tokens.customer), fcmTokens.join(","));

    /* If every admin turns a type off, nothing is sent for it. */
    await notify.saveAdminNotificationSettings(adminOn.id, {
      signup: { push: false, email: false },
    });
    await notify.saveAdminNotificationSettings(adminOff.id, {
      signup: { push: false, email: false },
    });
    fcmTokens.length = 0;
    await notify.notifyAdministrators({
      key: `test-signup-off-${stamp}`,
      kind: "signup",
      alertType: "signup",
      title: "New signup",
      body: "A new customer registered.",
    });
    const signupRows = await query(
      `select push_status, email_status from notifications where dedupe_key = $1`,
      [`admin-event:test-signup-off-${stamp}`]
    );
    check(
      "all admins off means no push and no email for that type",
      fcmTokens.length === 0 &&
        signupRows.length === 2 &&
        signupRows.every((row) => row.push_status === "skipped" && row.email_status === "skipped"),
      JSON.stringify({ fcm: fcmTokens.length, rows: signupRows })
    );
  } catch (error) {
    console.log("FAIL send harness —", error.message);
    failures += 1;
  } finally {
    globalThis.fetch = realFetch;
    await closeDb();
  }

  console.log(failures === 0 ? "ALL ADMIN NOTIFICATION CHECKS PASSED" : `${failures} FAILURE(S)`);
  fs.rmSync(dbDir, { recursive: true, force: true });
  fs.rmSync(apiDb, { recursive: true, force: true });
  process.exit(failures === 0 ? 0 : 1);
}
