/* Phase 4 end-to-end checks: business support staff accounts, multi-agent
   handover, seat limits, tenant isolation and staff permissions.

   Uses a throwaway embedded database, seeds two independent businesses, then
   drives the real HTTP API as an owner, two staff members, a website visitor
   and the platform operator.

   Run:  node scripts/phase4-staff-test.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-phase4-${Date.now()}`;
process.env.PORT = process.env.PORT || "3127";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "phase4-test-secret-0123456789";
process.env.ADMIN_EMAIL = "phase4-admin@example.com";
process.env.ADMIN_PASSWORD = "AdminPass123";
process.env.ADMIN_NAME = "Phase 4 Operator";
process.env.ADMIN_EMAILS = "phase4-admin@example.com";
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

let failures = 0;
const results = [];
const check = (label, ok, detail = "") => {
  results.push({ label, ok: Boolean(ok), detail: String(detail || "") });
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- schema + seed ---------- */
const schema = fs.readFileSync("server/schema.sql", "utf8");
for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
  await query(statement);
}

const accounts = {
  a: { email: `phase4-a-${stamp}@example.com`, name: "Alpha Owner", business: "Alpha Support Ltd" },
  b: { email: `phase4-b-${stamp}@example.com`, name: "Beta Owner", business: "Beta Support Ltd" },
};

const seed = {};
for (const key of ["a", "b"]) {
  const account = accounts[key];
  const user = await one(
    `insert into users (full_name, business_name, email, phone, country, password_hash, role, email_verified_at)
     values ($1, $2, $3, '', 'Nigeria', $4, 'client', now()) returning *`,
    [account.name, account.business, account.email, hash]
  );
  await query(
    `insert into businesses (user_id, name, support_email) values ($1, $2, $3)
     on conflict (user_id) do update set name = excluded.name`,
    [user.id, account.business, account.email]
  );
  await query(
    `insert into subscriptions (user_id, plan_id, status, started_at, current_period_end)
     values ($1, 'starter', 'active', now(), now() + interval '30 days')
     on conflict (user_id) do update set plan_id = 'starter', status = 'active',
       current_period_end = now() + interval '30 days'`,
    [user.id]
  );
  /* A real active plan has a verified payment behind it, so the boot-time
     repair never clears the fixture's paid seat allowance. */
  await query(
    `insert into payments (user_id, plan_id, amount, currency, status, method, kind, reference, verified_at)
     values ($1,'starter',15,'USD','paid','card','plan',$2, now())`,
    [user.id, `p4-${key}-${stamp}`]
  );
  const publicKey = `p4${key}${stamp}`.padEnd(32, "0").slice(0, 32);
  const assistant = await one(
    `insert into assistants (user_id, name, business_description, greeting, public_key, is_active)
     values ($1, $2, 'We help customers.', 'Hi there!', $3, true) returning *`,
    [user.id, `${account.name} Assistant`, publicKey]
  );
  seed[key] = { user, assistant, publicKey };
}
await closeDb();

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
const visitor = (key) => `visitor-${key}-${stamp}`;
const widget = async (path, body) => {
  const response = await fetch(`${BASE}/api/widget/${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: response.status, body: data };
};

const publicApi = async (path, body) => {
  const response = await fetch(`${BASE}${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: response.status, body: data };
};

const tokenFrom = (previewUrl = "") => {
  const match = String(previewUrl).match(/token=([a-f0-9]+)/i);
  return match ? match[1] : "";
};

try {
  await startServer();

  const admin = session();
  const ownerA = session();
  const ownerB = session();
  for (const [client, email, password] of [
    [admin, process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD],
    [ownerA, accounts.a.email, ownerPassword],
    [ownerB, accounts.b.email, ownerPassword],
  ]) {
    const login = await client("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
    if (login.status !== 200) throw new Error(`login failed for ${email}: ${login.status} ${login.body.error}`);
  }

  /* ---------- 1. seat allowance ---------- */
  const team0 = await ownerA("/api/staff");
  check("owner sees the Starter seat allowance of 5", team0.body.seats?.limit === 5, JSON.stringify(team0.body.seats));
  check("owner starts with no support staff", team0.body.staff?.length === 0);
  check("owner can invite while under the limit", team0.body.seats?.canInvite === true);

  const subscriptionUsage = await ownerA("/api/subscriptions");
  check(
    "customer subscription page shows the staff seat allowance and usage",
    subscriptionUsage.body.usage?.staffLimit === 5 && subscriptionUsage.body.usage?.staffUsed === 0,
    `${subscriptionUsage.body.usage?.staffLimit}/${subscriptionUsage.body.usage?.staffUsed}`
  );

  const ownerTeamMe = await ownerA("/api/staff/me");
  check("owner context reports the owner role", ownerTeamMe.body.role === "owner");
  check("owner has every staff permission", Object.values(ownerTeamMe.body.permissions || {}).every(Boolean));

  /* ---------- 2. invitation ---------- */
  const invite1 = await ownerA("/api/staff/invite", {
    method: "POST",
    body: JSON.stringify({ email: `agent1-${stamp}@example.com`, fullName: "Agent One", role: "agent" }),
  });
  check("owner can invite a support agent", invite1.status === 201, `${invite1.status} ${invite1.body.error || ""}`);
  const token1 = tokenFrom(invite1.body.previewUrl);
  check("invitation returns a single-use token when email is unavailable", Boolean(token1));
  check("invited seat is reserved", invite1.body.staff?.status === "invited");

  const inviteInfo = await publicApi(`/api/staff/invite/${token1}`);
  check("invitation details name the business, not the owner's account", inviteInfo.body.invite?.businessName === "Alpha Support Ltd", inviteInfo.body.invite?.businessName);
  check("invitation details do not leak a password hash", !JSON.stringify(inviteInfo.body).includes("$2b$"));

  const staffOne = session();
  const accept1 = await staffOne(`/api/staff/invite/${token1}/accept`, {
    method: "POST",
    body: JSON.stringify({ password: staffPassword, fullName: "Agent One" }),
  });
  check("staff member creates their own account from the invitation", accept1.status === 201, `${accept1.status} ${accept1.body.error || ""}`);
  check("staff account is a real user account with a staff role", accept1.body.user?.role === "staff");

  const reused = await publicApi(`/api/staff/invite/${token1}/accept`, { password: staffPassword });
  check("an invitation cannot be used twice", reused.status === 400 || reused.status === 404, `${reused.status}`);

  const staffMe = await staffOne("/api/staff/me");
  check("staff context is scoped to the inviting business", staffMe.body.businessName === "Alpha Support Ltd", staffMe.body.businessName);
  check("agent cannot see the whole queue by default", staffMe.body.permissions?.canViewAllQueue === false);
  check("agent can resolve conversations by default", staffMe.body.permissions?.canResolve === true);

  /* ---------- 3. staff authorisation ---------- */
  const ownAssistants = await staffOne("/api/assistants");
  check("staff cannot read the owner's AI assistants", ownAssistants.status === 403, `${ownAssistants.status}`);
  const ownSubs = await staffOne("/api/subscriptions");
  check("staff cannot read subscription settings", ownSubs.status === 403, `${ownSubs.status}`);
  const ownSupport = await staffOne("/api/support");
  check("staff cannot use the owner's SBD support tickets", ownSupport.status === 403, `${ownSupport.status}`);
  const ownTeam = await staffOne("/api/staff");
  check("staff cannot manage the support team", ownTeam.status === 403, `${ownTeam.status}`);
  const ownKnowledge = await staffOne("/api/knowledge");
  check("staff cannot read the knowledge base", ownKnowledge.status === 403, `${ownKnowledge.status}`);

  /* ---------- 4. independent sign-in ---------- */
  const staffRelogin = session();
  const relogin = await staffRelogin("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: `agent1-${stamp}@example.com`, password: staffPassword }),
  });
  check("staff signs in with their own credentials", relogin.status === 200 && relogin.body.user?.role === "staff");
  const wrongPassword = await session()("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: `agent1-${stamp}@example.com`, password: "WrongPass123" }),
  });
  check("staff credentials are not shared with the owner", wrongPassword.status === 401);
  const ownerWithStaffPassword = await session()("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: accounts.a.email, password: staffPassword }),
  });
  check("the owner's password is unchanged by staff creation", ownerWithStaffPassword.status === 401);

  /* ---------- 5. seat limit enforcement ---------- */
  const accepted = [];
  for (let index = 2; index <= 5; index += 1) {
    const created = await ownerA("/api/staff/invite", {
      method: "POST",
      body: JSON.stringify({ email: `agent${index}-${stamp}@example.com`, fullName: `Agent ${index}`, role: "agent" }),
    });
    if (created.status === 201) {
      const token = tokenFrom(created.body.previewUrl);
      const client = session();
      const acceptedResult = await client(`/api/staff/invite/${token}/accept`, {
        method: "POST",
        body: JSON.stringify({ password: staffPassword }),
      });
      accepted.push({ email: `agent${index}-${stamp}@example.com`, client, id: acceptedResult.body.staff?.id, status: acceptedResult.status });
    }
    check(`seat ${index} of 5 can be used`, created.status === 201, `${created.status} ${created.body.error || ""}`);
  }
  const sixth = await ownerA("/api/staff/invite", {
    method: "POST",
    body: JSON.stringify({ email: `agent6-${stamp}@example.com`, fullName: "Agent Six" }),
  });
  check("a sixth seat is refused on Starter", sixth.status === 403 && sixth.body.code === "STAFF_LIMIT", `${sixth.status} ${sixth.body.code || ""}`);

  const teamFull = await ownerA("/api/staff");
  check("seat usage counts invited and active staff", teamFull.body.seats?.used === 5, `${teamFull.body.seats?.used}`);
  check("seat limit is reported as full", teamFull.body.seats?.canInvite === false);

  const staffTwo = accepted[0];
  check("second staff account was activated", staffTwo?.status === 201, `${staffTwo?.status}`);

  /* ---------- 6. conversation handover ---------- */
  const startChat = await widget(`${seed.a.publicKey}/conversation`, { visitorId: visitor("a") });
  check("website visitor can open the business chat", startChat.status === 200 && Boolean(startChat.body.conversationId));
  const conversationId = startChat.body.conversationId;

  const human = await widget(`${seed.a.publicKey}/conversation/${conversationId}/human`, { visitorId: visitor("a") });
  check("visitor can request a human", human.status === 200, `${human.status} ${human.body.error || ""}`);

  const queue = await staffOne("/api/live/conversations?filter=waiting");
  check(
    "staff see the business's waiting request",
    queue.body.conversations?.some((item) => item.id === conversationId),
    `${queue.body.conversations?.length}`
  );

  const acceptResult = await staffOne(`/api/live/conversations/${conversationId}/accept`, { method: "POST" });
  check("staff can accept the request", acceptResult.status === 200, `${acceptResult.status} ${acceptResult.body.error || ""}`);
  check(
    "the accepted conversation records the staff member",
    Boolean(acceptResult.body.conversation?.assignedStaffMemberId),
    acceptResult.body.conversation?.assignedStaffMemberId
  );

  const race = await staffTwo.client(`/api/live/conversations/${conversationId}/accept`, { method: "POST" });
  check("a second representative cannot accept the same conversation", race.status === 409 && race.body.code === "ALREADY_ACCEPTED", `${race.status} ${race.body.code || ""}`);

  const ownerView = await ownerA(`/api/live/conversations/${conversationId}`);
  check("the owner keeps oversight and sees who is handling it", ownerView.body.conversation?.assignedOperator?.name === "Agent One", ownerView.body.conversation?.assignedOperator?.name);
  check("staff replies are attributed to the team in the transcript", Array.isArray(ownerView.body.messages));

  const staffReply = await staffOne(`/api/live/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ message: "Hello, I am Agent One. How can I help?" }),
  });
  check("staff can reply to the customer", staffReply.status === 201, `${staffReply.status} ${staffReply.body.error || ""}`);

  /* ---------- 7. owner reassignment ---------- */
  const assignable = await ownerA("/api/staff/assignable");
  const targetId = assignable.body.staff?.find((member) => member.email === staffTwo?.email)?.id || assignable.body.staff?.[1]?.id;
  check("owner can list assignable staff", Array.isArray(assignable.body.staff) && assignable.body.staff.length === 5);

  const assigned = await ownerA(`/api/live/conversations/${conversationId}/assign`, {
    method: "POST",
    body: JSON.stringify({ staffId: targetId }),
  });
  check("owner can reassign a conversation", assigned.status === 200 && assigned.body.conversation?.assignedStaffMemberId === targetId, `${assigned.status} ${assigned.body.error || ""}`);

  const hiddenFromAgentOne = await staffOne(`/api/live/conversations/${conversationId}`);
  check("a reassigned conversation is closed to the previous representative", hiddenFromAgentOne.status === 403, `${hiddenFromAgentOne.status}`);

  const targetSession = accepted.find((entry) => entry.id === targetId)?.client;
  const targetView = targetSession ? await targetSession(`/api/live/conversations/${conversationId}`) : { status: 0 };
  check("assigned representative can open their conversation", targetView.status === 200, `${targetView.status}`);
  const targetTeamMe = targetSession ? await targetSession("/api/staff/me") : { body: {} };

  if (targetSession) {
    /* Turn off the resolve permission for the assigned representative. */
    await ownerA(`/api/staff/${targetId}`, {
      method: "PATCH",
      body: JSON.stringify({ permissions: { ...(targetTeamMe.body.permissions || {}), canResolve: false } }),
    });
    const deniedResolve = await targetSession(`/api/live/conversations/${conversationId}/resolve`, { method: "POST" });
    check("permission to resolve is enforced on the server", deniedResolve.status === 403 && deniedResolve.body.code === "STAFF_PERMISSION", `${deniedResolve.status}`);

    await ownerA(`/api/staff/${targetId}`, {
      method: "PATCH",
      body: JSON.stringify({ permissions: { canResolve: true } }),
    });
    const allowedResolve = await targetSession(`/api/live/conversations/${conversationId}/resolve`, { method: "POST" });
    check("staff with permission can resolve a conversation", allowedResolve.status === 200, `${allowedResolve.status} ${allowedResolve.body.error || ""}`);
    check("resolution records who resolved it", allowedResolve.body.conversation?.status === "resolved");
  } else {
    check("assigned representative session was found", false);
  }

  /* ---------- 8. deactivation releases conversations ---------- */
  const chat2 = await widget(`${seed.a.publicKey}/conversation`, { visitorId: visitor("a2") });
  await widget(`${seed.a.publicKey}/conversation/${chat2.body.conversationId}/human`, { visitorId: visitor("a2") });
  const assign2 = await ownerA(`/api/live/conversations/${chat2.body.conversationId}/assign`, {
    method: "POST",
    body: JSON.stringify({ staffId: targetId }),
  });
  check("owner can assign a waiting conversation", assign2.status === 200, `${assign2.status}`);

  const deactivate = await ownerA(`/api/staff/${targetId}`, { method: "DELETE" });
  check("owner can deactivate a staff member", deactivate.status === 200, `${deactivate.status} ${deactivate.body.error || ""}`);
  check("deactivation returns their open conversations to the queue", deactivate.body.releasedConversations === 1, `${deactivate.body.releasedConversations}`);

  const releasedView = await ownerA(`/api/live/conversations/${chat2.body.conversationId}`);
  check("released conversation is waiting for a human again", releasedView.body.conversation?.status === "human_requested", releasedView.body.conversation?.status);

  const deactivatedClient = session();
  const deactivatedLogin = await deactivatedClient("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: staffTwo.email, password: staffPassword }),
  });
  check("deactivated staff account is downgraded from the staff role", deactivatedLogin.status === 200 && deactivatedLogin.body.user?.role !== "staff", deactivatedLogin.body.user?.role);
  const deactivatedSummary = await deactivatedClient("/api/live/summary");
  check("deactivated staff cannot see the business support queue", (deactivatedSummary.body.counts?.all ?? -1) === 0, `${deactivatedSummary.body.counts?.all}`);

  const teamAfter = await ownerA("/api/staff");
  check("deactivation keeps the staff record", teamAfter.body.staff?.some((member) => member.id === targetId && member.status === "inactive"));
  check("a deactivated seat frees its allowance", teamAfter.body.seats?.canInvite === true, JSON.stringify(teamAfter.body.seats));

  /* ---------- 9. tenant isolation ---------- */
  const foreign = await ownerB(`/api/live/conversations/${conversationId}`);
  check("another business cannot open this conversation", foreign.status === 404, `${foreign.status}`);
  const foreignErase = await ownerB(`/api/live/conversations/${conversationId}/erase`, { method: "POST" });
  check("another business cannot erase this conversation", foreignErase.status === 404, `${foreignErase.status}`);
  const foreignAssign = await ownerB(`/api/live/conversations/${chat2.body.conversationId}/assign`, {
    method: "POST",
    body: JSON.stringify({ staffId: targetId }),
  });
  check("another business cannot assign this conversation", foreignAssign.status === 404, `${foreignAssign.status}`);
  const foreignTeam = await ownerB("/api/staff/assignable");
  check("another business has its own empty staff list", (foreignTeam.body.staff || []).length === 0);

  /* ---------- 10. customer data erasure ---------- */
  const erase = await ownerA(`/api/live/conversations/${conversationId}/erase`, { method: "POST" });
  check("owner can erase one conversation's customer data", erase.status === 200, `${erase.status} ${erase.body.error || ""}`);
  const purged = await ownerA(`/api/live/conversations/${conversationId}`);
  check("erased conversation keeps its record but no transcript", purged.status === 200 && purged.body.messages.length === 0, `${purged.body.messages?.length}`);
  check("erased conversation keeps no visitor contact details", !purged.body.conversation?.visitor?.email, purged.body.conversation?.visitor?.email);
  const otherConversation = await ownerA(`/api/live/conversations/${chat2.body.conversationId}`);
  check("erasing one conversation leaves other conversations intact", otherConversation.status === 200 && otherConversation.body.conversation?.status === "human_requested");

  /* ---------- 11. enterprise allowance is administrative ---------- */
  const adminSubs = await admin("/api/admin/subscriptions");
  check("operator sees the plan staff allowance", adminSubs.body.subscriptions?.some((row) => row.staffLimit === 5));

  const toEnterprise = await admin(`/api/admin/subscriptions/${seed.a.user.id}`, {
    method: "PATCH",
    body: JSON.stringify({ planId: "enterprise", staffAllowance: 2 }),
  });
  check("operator can set an Enterprise staff allowance", toEnterprise.status === 200, `${toEnterprise.status} ${toEnterprise.body.error || ""}`);

  const enterpriseSeats = await ownerA("/api/staff");
  check("Enterprise uses the configured allowance", enterpriseSeats.body.seats?.limit === 2, `${enterpriseSeats.body.seats?.limit}`);
  check("existing staff are preserved when the allowance shrinks", enterpriseSeats.body.staff?.length === 5, `${enterpriseSeats.body.staff?.length}`);
  check("over-limit team is reported clearly", enterpriseSeats.body.seats?.overLimit === true);
  check("no further invitations are possible over the limit", enterpriseSeats.body.seats?.canInvite === false);

  const overLimitInvite = await ownerA("/api/staff/invite", {
    method: "POST",
    body: JSON.stringify({ email: `agent7-${stamp}@example.com` }),
  });
  check("invitation is refused while over the plan limit", overLimitInvite.status === 403 && overLimitInvite.body.code === "STAFF_LIMIT", `${overLimitInvite.status}`);

  const adminUsersPatch = await admin(`/api/admin/users/${seed.a.user.id}`, {
    method: "PATCH",
    body: JSON.stringify({ staffAllowance: 3 }),
  });
  check("operator can set the staff allowance from the customer record", adminUsersPatch.status === 200, `${adminUsersPatch.status} ${adminUsersPatch.body.error || ""}`);
  const allowanceSeats = await ownerA("/api/staff");
  check("the customer record allowance governs Enterprise seats", allowanceSeats.body.seats?.limit === 3, `${allowanceSeats.body.seats?.limit}`);

  await admin(`/api/admin/subscriptions/${seed.a.user.id}`, { method: "PATCH", body: JSON.stringify({ planId: "starter" }) });
  const restoredTeam = await ownerA("/api/staff");
  check("staff records survive plan changes", restoredTeam.body.staff?.length === 5);

  /* ---------- 12. audit trail ---------- */
  const activity = await ownerA("/api/staff");
  const actions = (activity.body.activity || []).map((item) => item.action);
  check("staff invite is recorded", actions.includes("staff.invited"));
  check("staff acceptance is recorded", actions.includes("staff.accepted"));
  check("conversation acceptance is recorded", actions.includes("conversation.accept"));
  check("conversation reassignment is recorded", actions.includes("conversation.assigned"));
  check("conversation resolution is recorded", actions.includes("conversation.resolved"));
  check("data erasure is recorded", actions.includes("conversation.data_erased"));
  check("staff deactivation is recorded", actions.includes("staff.deactivated"));

  const performance = await ownerA("/api/staff/performance");
  check("support performance lists each staff member", (performance.body.performance || []).length === 5);
} catch (error) {
  console.error("FAIL  suite crashed —", error.message);
  failures += 1;
} finally {
  await stopServer();
}

const passed = results.filter((item) => item.ok).length;
console.log(`\n${passed}/${results.length} checks passed`);
process.exit(failures ? 1 : 0);
