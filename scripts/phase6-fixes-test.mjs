/* Post-Phase-5 checks: role-based notification visibility/unread counts and the
   Support team controls.

   Two independent businesses, an agent of each, a plain customer and the
   platform operator are driven through the real HTTP API. A throwaway embedded
   database is used, so nothing here touches a real account.

   Run:  node scripts/phase6-fixes-test.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-phase6-${Date.now()}`;
process.env.PORT = process.env.PORT || "3131";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "phase6-test-secret-0123456789";
process.env.ADMIN_EMAIL = "phase6-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Phase 6 Operator";
process.env.ADMIN_EMAILS = "phase6-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";

const { spawn } = await import("node:child_process");
const bcrypt = (await import("bcryptjs")).default;
const fs = (await import("node:fs")).default;
const { query, one, closeDb } = await import("../server/db.js");

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const stamp = Date.now();
const ownerPassword = "Str0ngPass!23";
const staffPassword = "StaffPass!23";
const hash = await bcrypt.hash(ownerPassword, 10);
const staffHash = await bcrypt.hash(staffPassword, 10);

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const schema = fs.readFileSync("server/schema.sql", "utf8");
for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
  await query(statement);
}

/* ---------- seed two businesses, their agents and an unrelated customer ---------- */

const seedUser = async ({ email, name, role = "client", business = "", passwordHash = hash }) =>
  one(
    `insert into users (full_name, business_name, email, phone, country, password_hash, role, email_verified_at)
     values ($1, $2, $3, '', 'Nigeria', $4, $5, now()) returning *`,
    [name, business, email, passwordHash, role]
  );

const seedBusiness = async (user, name) => {
  await query(
    `insert into businesses (user_id, name, support_email) values ($1, $2, $3)
     on conflict (user_id) do update set name = excluded.name`,
    [user.id, name, user.email]
  );
  await query(
    `insert into subscriptions (user_id, plan_id, status, started_at, current_period_end)
     values ($1, 'starter', 'active', now(), now() + interval '30 days')`,
    [user.id]
  );
  /* A real active plan has a verified payment behind it, so the boot-time
     repair never clears the fixture's paid seat allowance. */
  await query(
    `insert into payments (user_id, plan_id, amount, currency, status, method, kind, reference, verified_at)
     values ($1,'starter',15,'USD','paid','card','plan',$2, now())`,
    [user.id, `p6-pay-${String(user.id).slice(0, 8)}-${stamp}`]
  );
  const publicKey = `p6${String(user.id).slice(0, 8)}${stamp}`.padEnd(32, "0").slice(0, 32);
  return one(
    `insert into assistants (user_id, name, business_description, greeting, public_key, is_active)
     values ($1, $2, 'We help customers.', 'Hi there!', $3, true) returning *`,
    [user.id, `${name} Assistant`, publicKey]
  );
};

const ownerA = await seedUser({ email: `p6-alpha-${stamp}@example.com`, name: "Alpha Owner", business: "Alpha Support Ltd" });
const ownerB = await seedUser({ email: `p6-beta-${stamp}@example.com`, name: "Beta Owner", business: "Beta Support Ltd" });
const customer = await seedUser({ email: `p6-customer-${stamp}@example.com`, name: "Plain Customer" });
const assistantA = await seedBusiness(ownerA, "Alpha Support Ltd");
const assistantB = await seedBusiness(ownerB, "Beta Support Ltd");

const conversationA = await one(
  "insert into conversations (user_id, assistant_id, title) values ($1, $2, 'Alpha visitor') returning *",
  [ownerA.id, assistantA.id]
);
const conversationB = await one(
  "insert into conversations (user_id, assistant_id, title) values ($1, $2, 'Beta visitor') returning *",
  [ownerB.id, assistantB.id]
);

const seedStaff = async ({ owner, email, name, role = "agent", status = "active", permissions = {} }) => {
  const user = await seedUser({ email, name, role: status === "active" ? "staff" : "staff", passwordHash: staffHash });
  const member = await one(
    `insert into staff_members (owner_id, user_id, email, full_name, role, permissions, status, accepted_at)
     values ($1, $2, $3, $4, $5, $6, $7, case when $7 = 'active' then now() else null end) returning *`,
    [owner.id, user.id, email, name, role, JSON.stringify(permissions), status]
  );
  return { user, member };
};

const staffA = await seedStaff({
  owner: ownerA,
  email: `p6-agent-alpha-${stamp}@example.com`,
  name: "Agent Alpha",
  permissions: { canResolve: true, canAssign: true },
});
const staffB = await seedStaff({ owner: ownerB, email: `p6-agent-beta-${stamp}@example.com`, name: "Agent Beta" });
const staffInactive = await seedStaff({
  owner: ownerA,
  email: `p6-agent-gone-${stamp}@example.com`,
  name: "Agent Gone",
  status: "inactive",
});

const seedNotification = ({ user, title, key, conversation = null, read = false, kind = "system" }) =>
  one(
    `insert into notifications (user_id, kind, level, title, body, link, conversation_id, dedupe_key, read_at)
     values ($1, $2, 'info', $3, 'Test notification body', $4, $5, $6, case when $7 then now() else null end)
     returning *`,
    [
      user.id,
      kind,
      title,
      conversation ? `/dashboard?tab=live&conversation=${conversation.id}` : "/dashboard",
      conversation?.id || null,
      key,
      read,
    ]
  );

const noteOwnerA1 = await seedNotification({ user: ownerA, title: "Alpha unread one", key: `p6-a1-${stamp}` });
await seedNotification({ user: ownerA, title: "Alpha unread two", key: `p6-a2-${stamp}` });
const noteOwnerARead = await seedNotification({ user: ownerA, title: "Alpha already read", key: `p6-a3-${stamp}`, read: true });
const noteOwnerB1 = await seedNotification({ user: ownerB, title: "Beta private alert", key: `p6-b1-${stamp}` });
const noteStaffAOwn = await seedNotification({
  user: staffA.user,
  title: "Conversation assigned to you",
  key: `p6-sa-${stamp}`,
  conversation: conversationA,
  kind: "staff_assignment",
});
const noteStaffACross = await seedNotification({
  user: staffA.user,
  title: "Other business conversation",
  key: `p6-sa-cross-${stamp}`,
  conversation: conversationB,
  kind: "staff_assignment",
});
await seedNotification({
  user: staffB.user,
  title: "Beta agent assignment",
  key: `p6-sb-${stamp}`,
  conversation: conversationB,
  kind: "staff_assignment",
});
await seedNotification({ user: customer, title: "Your SBD reply", key: `p6-c-${stamp}` });

await closeDb();

/* ---------- server + sessions ---------- */

let child = null;
function session() {
  let cookie = "";
  const client = async (path, options = {}) => {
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
  client.cookie = () => cookie;
  return client;
}

async function startServer() {
  child = spawn("node", ["server/index.js"], { cwd: process.cwd(), env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
  for (let i = 0; i < 80; i += 1) {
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
  await Promise.race([exited, sleep(4000)]);
  child = null;
}

async function login(client, email, password) {
  const result = await client("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
  if (result.status !== 200) throw new Error(`login failed for ${email}: ${result.status} ${result.body.error}`);
  return result.body.user;
}

/* One server-sent-events reader. Text is collected in the background so a test
   can assert on what arrived within a window. */
async function openStream(cookie) {
  const controller = new AbortController();
  const response = await fetch(`${BASE}/api/live/stream`, {
    headers: { cookie, accept: "text/event-stream" },
    signal: controller.signal,
  });
  let text = "";
  (async () => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      /* aborted */
    }
  })();
  return {
    get text() {
      return text;
    },
    close() {
      controller.abort();
    },
  };
}
const notificationEvents = (text) => (text.match(/event: notification/g) || []).length;

try {
  await startServer();

  const operator = session();
  const alpha = session();
  const beta = session();
  const agentAlpha = session();
  const agentBeta = session();
  const agentGone = session();
  const plain = session();

  await login(operator, process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD);
  await login(alpha, ownerA.email, ownerPassword);
  await login(beta, ownerB.email, ownerPassword);
  await login(agentAlpha, staffA.user.email, staffPassword);
  await login(agentBeta, staffB.user.email, staffPassword);
  await login(agentGone, staffInactive.user.email, staffPassword);
  await login(plain, customer.email, ownerPassword);

  /* ---------- 1. notification visibility and counts ---------- */
  const alphaCentre = await alpha("/api/notifications?limit=50");
  check("owner notification page loads", alphaCentre.status === 200, `${alphaCentre.status}`);
  check("owner unread count covers only their own unread rows", alphaCentre.body.unread === 2, `unread=${alphaCentre.body.unread}`);
  const alphaTitles = (alphaCentre.body.notifications || []).map((item) => item.title);
  check("owner sees their own read and unread notifications", alphaTitles.includes("Alpha unread one") && alphaTitles.includes("Alpha already read"));
  check("owner never sees another business's notification", !alphaTitles.includes("Beta private alert"), alphaTitles.join(", "));
  check("owner never sees a representative's notifications", !alphaTitles.includes("Conversation assigned to you"));

  const alphaBadge = await alpha("/api/notifications?limit=1");
  check("badge count matches the notification page", alphaBadge.body.unread === alphaCentre.body.unread, `${alphaBadge.body.unread} vs ${alphaCentre.body.unread}`);

  const betaCentre = await beta("/api/notifications?limit=50");
  check("second business sees only its own unread count", betaCentre.body.unread === 1, `unread=${betaCentre.body.unread}`);

  const crossRead = await alpha(`/api/notifications/${noteOwnerB1.id}/read`, { method: "POST" });
  check("owner cannot mark another business's notification read by id", crossRead.status === 404, `${crossRead.status}`);
  const betaAfterCross = await beta("/api/notifications?limit=1");
  check("the refused read did not change the other account's count", betaAfterCross.body.unread === 1, `unread=${betaAfterCross.body.unread}`);

  const alphaMarkOwn = await alpha(`/api/notifications/${noteOwnerA1.id}/read`, { method: "POST" });
  check("owner can mark their own notification read", alphaMarkOwn.status === 200 && alphaMarkOwn.body.notification?.read === true);
  check("read response returns the recalculated count", alphaMarkOwn.body.unread === 1, `unread=${alphaMarkOwn.body.unread}`);
  const betaUnaffected = await beta("/api/notifications?limit=1");
  check("one owner's read action leaves the other business untouched", betaUnaffected.body.unread === 1);

  const alphaReadAll = await alpha("/api/notifications/read-all", { method: "POST" });
  check("mark all read clears only this account", alphaReadAll.body.unread === 0, `unread=${alphaReadAll.body.unread}`);
  const betaStillUnread = await beta("/api/notifications?limit=1");
  check("mark all read in one business does not clear another", betaStillUnread.body.unread === 1);

  /* ---------- 2. representative scope ---------- */
  const agentCentre = await agentAlpha("/api/notifications?limit=50");
  check("representative notification page loads", agentCentre.status === 200, `${agentCentre.status} ${agentCentre.body.error || ""}`);
  const agentTitles = (agentCentre.body.notifications || []).map((item) => item.title);
  check("representative sees the assignment addressed to their seat", agentTitles.includes("Conversation assigned to you"), agentTitles.join(", "));
  check("representative cannot see another business's conversation notification", !agentTitles.includes("Other business conversation"), agentTitles.join(", "));
  check("representative never sees the owner's private alerts", !agentTitles.includes("Beta private alert") && !agentTitles.includes("Alpha unread two"));
  check("representative unread count equals their readable rows", agentCentre.body.unread === 1, `unread=${agentCentre.body.unread}`);

  const agentCross = await agentAlpha(`/api/notifications/${noteStaffACross.id}/read`, { method: "POST" });
  check("representative cannot read a cross-business notification by id", agentCross.status === 404, `${agentCross.status}`);
  const agentOwnerRow = await agentAlpha(`/api/notifications/${noteOwnerARead.id}/read`, { method: "POST" });
  check("representative cannot read the owner's notification by id", agentOwnerRow.status === 404, `${agentOwnerRow.status}`);
  const agentOwn = await agentAlpha(`/api/notifications/${noteStaffAOwn.id}/read`, { method: "POST" });
  check("representative can read their own assignment", agentOwn.status === 200 && agentOwn.body.unread === 0);

  const agentBetaCentre = await agentBeta("/api/notifications?limit=50");
  check("the second representative sees only their business", agentBetaCentre.body.unread === 1 && (agentBetaCentre.body.notifications || []).length === 1);

  const inactiveCentre = await agentGone("/api/notifications");
  check("an inactive support seat is refused notifications", inactiveCentre.status === 403 && inactiveCentre.body.code === "STAFF_INACTIVE", `${inactiveCentre.status} ${inactiveCentre.body.code || ""}`);

  const customerCentre = await plain("/api/notifications?limit=50");
  check("a plain customer sees only their own notifications", customerCentre.body.unread === 1 && (customerCentre.body.notifications || []).length === 1);

  /* ---------- 3. administrator notifications stay operator-only ---------- */
  check("customer cannot read administrator notifications", (await plain("/api/admin/notifications")).status === 404);
  check("customer cannot mark administrator notifications read", (await plain("/api/admin/notifications/read", { method: "POST", body: JSON.stringify({ keys: [] }) })).status === 404);
  check("representative cannot read administrator notifications", (await agentAlpha("/api/admin/notifications")).status === 404);
  const operatorFeed = await operator("/api/admin/notifications");
  check("operator notification feed is available to the operator", operatorFeed.status === 200, `${operatorFeed.status}`);
  const operatorOwn = await operator("/api/notifications?limit=50");
  check("the operator's own notification centre is not the global feed", Array.isArray(operatorOwn.body.notifications) && !operatorOwn.body.notifications.some((item) => item.title === "Beta private alert"));

  /* ---------- 4. representative authorisation is unchanged ---------- */
  check("representative still cannot manage the support team", (await agentAlpha("/api/staff")).status === 403);
  check("representative still cannot read owner billing", (await agentAlpha("/api/usage")).status === 403);
  const agentMe = await agentAlpha("/api/staff/me");
  check("representative context is still scoped to the inviting business", agentMe.body.businessName === "Alpha Support Ltd", agentMe.body.businessName);

  /* ---------- 5. support team controls ---------- */
  const teamA = await alpha("/api/staff");
  check("support team page data loads for the owner", teamA.status === 200 && Array.isArray(teamA.body.staff), `${teamA.status}`);
  const assignable = await alpha("/api/staff/assignable");
  const assignableEmails = (assignable.body.staff || []).map((member) => member.email);
  check("assignable list offers active representatives", assignableEmails.includes(staffA.user.email), assignableEmails.join(", "));
  check("assignable list never offers an inactive seat", !assignableEmails.includes(staffInactive.user.email));

  const invite = await alpha("/api/staff/invite", {
    method: "POST",
    body: JSON.stringify({ email: `p6-invited-${stamp}@example.com`, fullName: "Invited Person", role: "agent" }),
  });
  check("owner can invite a representative", invite.status === 201, `${invite.status} ${invite.body.error || ""}`);
  const invitedId = invite.body.staff?.id;
  check("the invited seat starts as an agent", invite.body.staff?.role === "agent");

  /* This is the control that previously could not be clicked at all. */
  const promoted = await alpha(`/api/staff/${invitedId}`, { method: "PATCH", body: JSON.stringify({ role: "manager" }) });
  check("the role menu works before the invitation is accepted", promoted.status === 200 && promoted.body.staff?.role === "manager", `${promoted.status} ${promoted.body.error || ""}`);
  const demoted = await alpha(`/api/staff/${invitedId}`, { method: "PATCH", body: JSON.stringify({ role: "agent" }) });
  check("the role menu works in both directions", demoted.status === 200 && demoted.body.staff?.role === "agent");
  const inviteAfterRole = await alpha("/api/staff");
  check("the changed role is saved on the team list", inviteAfterRole.body.staff.find((member) => member.id === invitedId)?.role === "agent");

  const crossPatch = await beta(`/api/staff/${staffA.member.id}`, { method: "PATCH", body: JSON.stringify({ role: "manager" }) });
  check("another business cannot change this business's staff", crossPatch.status === 404, `${crossPatch.status}`);
  const staffPatch = await agentAlpha(`/api/staff/${staffA.member.id}`, { method: "PATCH", body: JSON.stringify({ role: "manager" }) });
  check("a representative cannot change team roles", staffPatch.status === 403, `${staffPatch.status}`);

  /* ---------- 6. realtime channels ---------- */
  const alphaStream = await openStream(alpha.cookie());
  const agentStream = await openStream(agentAlpha.cookie());
  await sleep(700);
  check("realtime stream opens for the owner", alphaStream.text.includes("event: ready"));
  check("realtime stream opens for the representative", agentStream.text.includes("event: ready"));

  const assigned = await alpha(`/api/live/conversations/${conversationA.id}/assign`, {
    method: "POST",
    body: JSON.stringify({ staffId: staffA.member.id }),
  });
  check("owner can assign a conversation from the team menu", assigned.status === 200, `${assigned.status} ${assigned.body.error || ""}`);
  await sleep(1600);
  check("the assignment reaches the representative's own notification channel", agentStream.text.includes("event: notification"), `${notificationEvents(agentStream.text)} notification events`);
  check("the owner's business stream is not used for the representative's notification", !alphaStream.text.includes("event: notification"), `${notificationEvents(alphaStream.text)} notification events`);

  const agentAfterAssign = await agentAlpha("/api/notifications?limit=5");
  check("the staff assignment notification is readable and counted for the representative", agentAfterAssign.body.unread === 1, `unread=${agentAfterAssign.body.unread}`);
  check(
    "the assignment notification links to the assigned conversation",
    (agentAfterAssign.body.notifications || []).some((item) => item.conversationId === conversationA.id),
    JSON.stringify((agentAfterAssign.body.notifications || []).map((item) => item.conversationId))
  );

  /* The owner-addressed "joined your support team" alert must reach the owner's
     own channel and must never appear on the representative's stream. */
  const invite2 = await alpha("/api/staff/invite", {
    method: "POST",
    body: JSON.stringify({ email: `p6-joiner-${stamp}@example.com`, fullName: "Joiner", role: "agent" }),
  });
  const token = String(invite2.body.previewUrl || "").match(/token=([a-f0-9]+)/i)?.[1] || "";
  const joiner = session();
  const accepted = await joiner(`/api/staff/invite/${token}/accept`, {
    method: "POST",
    body: JSON.stringify({ password: staffPassword, fullName: "Joiner" }),
  });
  check("a second representative can join", accepted.status === 201, `${accepted.status} ${accepted.body.error || ""}`);
  await sleep(1600);
  check("the owner's own notification arrives on the owner's stream", alphaStream.text.includes("event: notification"), `${notificationEvents(alphaStream.text)} events`);
  check(
    "the owner's private notification never reaches a representative's stream",
    !agentStream.text.includes("joined your support team"),
    agentStream.text.slice(-300).replace(/\n/g, " ")
  );

  const ownerAfterJoin = await alpha("/api/notifications?limit=5");
  check("the owner's count reflects their own new notification", ownerAfterJoin.body.unread === 1, `unread=${ownerAfterJoin.body.unread}`);
  const agentUnaffectedByOwner = await agentAlpha("/api/notifications?limit=1");
  check("the owner's notification does not raise a representative's count", agentUnaffectedByOwner.body.unread === 1, `unread=${agentUnaffectedByOwner.body.unread}`);

  alphaStream.close();
  agentStream.close();
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  failures += 1;
} finally {
  await stopServer();
}

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
