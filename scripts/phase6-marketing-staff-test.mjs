/* Phase 6 additions: the staff personal dashboard/activity overview, staff
   profile and password self-service, lead conversion stages, and the operator
   marketing analytics endpoint.

   Two businesses, their agents, an inactive seat, a plain customer and the
   platform operator are driven through the real HTTP API against a throwaway
   embedded database.

   Run:  node scripts/phase6-marketing-staff-test.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-phase6b-${Date.now()}`;
process.env.PORT = process.env.PORT || "3132";
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "phase6b-test-secret-0123456789";
process.env.ADMIN_EMAIL = "phase6b-operator@example.com";
process.env.ADMIN_PASSWORD = "OperatorPass123";
process.env.ADMIN_NAME = "Phase 6B Operator";
process.env.ADMIN_EMAILS = "phase6b-operator@example.com";
process.env.WEBSITE_SYNC_SCHEDULER = "false";

const { spawn } = await import("node:child_process");
const bcrypt = (await import("bcryptjs")).default;
const fs = (await import("node:fs")).default;
const { query, one, closeDb } = await import("../server/db.js");

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const stamp = Date.now();
const ownerPassword = "Str0ngPass!23";
const staffPassword = "StaffPass!23";
const newStaffPassword = "StaffPass!24";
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
  const publicKey = `p6b${String(user.id).slice(0, 8)}${stamp}`.padEnd(32, "0").slice(0, 32);
  return one(
    `insert into assistants (user_id, name, business_description, greeting, public_key, is_active)
     values ($1, $2, 'We help customers.', 'Hi there!', $3, true) returning *`,
    [user.id, `${name} Assistant`, publicKey]
  );
};

const seedStaff = async ({ owner, email, name, role = "agent", status = "active", permissions = {} }) => {
  const user = await seedUser({ email, name, role: "staff", passwordHash: staffHash });
  const member = await one(
    `insert into staff_members (owner_id, user_id, email, full_name, role, permissions, status, accepted_at)
     values ($1, $2, $3, $4, $5, $6, $7, case when $7 = 'active' then now() else null end) returning *`,
    [owner.id, user.id, email, name, role, JSON.stringify(permissions), status]
  );
  return { user, member };
};

const ownerA = await seedUser({ email: `p6b-alpha-${stamp}@example.com`, name: "Alpha Owner", business: "Alpha Support Ltd" });
const ownerB = await seedUser({ email: `p6b-beta-${stamp}@example.com`, name: "Beta Owner", business: "Beta Support Ltd" });
const customer = await seedUser({ email: `p6b-customer-${stamp}@example.com`, name: "Plain Customer" });
const assistantA = await seedBusiness(ownerA, "Alpha Support Ltd");
const assistantB = await seedBusiness(ownerB, "Beta Support Ltd");

const staffA = await seedStaff({
  owner: ownerA,
  email: `p6b-agent-alpha-${stamp}@example.com`,
  name: "Agent Alpha",
  permissions: { canResolve: true, canAssign: true },
});
const staffB = await seedStaff({ owner: ownerB, email: `p6b-agent-beta-${stamp}@example.com`, name: "Agent Beta" });
const staffGone = await seedStaff({
  owner: ownerA,
  email: `p6b-agent-gone-${stamp}@example.com`,
  name: "Agent Gone",
  status: "inactive",
});

const conversationA = await one(
  `insert into conversations (user_id, assistant_id, title, status, takeover, human_assigned_to, assigned_staff_member_id, human_accepted_at)
   values ($1, $2, 'Alpha visitor', 'human_active', true, $3, $4, now()) returning *`,
  [ownerA.id, assistantA.id, staffA.user.id, staffA.member.id]
);
const conversationB = await one(
  "insert into conversations (user_id, assistant_id, title, channel) values ($1, $2, 'Beta visitor', 'widget') returning *",
  [ownerB.id, assistantB.id]
);
const conversationResolved = await one(
  `insert into conversations (user_id, assistant_id, title, status, takeover, assigned_staff_member_id, resolved_at)
   values ($1, $2, 'Alpha resolved', 'resolved', false, $3, now()) returning *`,
  [ownerA.id, assistantA.id, staffA.member.id]
);
await query(
  `insert into messages (conversation_id, role, content, author, status)
   values ($1, 'assistant', 'Thanks for waiting, we can help.', 'team', 'done')`,
  [conversationA.id]
);

await query(
  `insert into staff_activity (owner_id, staff_id, actor_id, conversation_id, action, meta)
   values ($1, $2, $3, $4, 'conversation.reply', '{}')`,
  [ownerA.id, staffA.member.id, staffA.user.id, conversationA.id]
);

const leadA = await one(
  `insert into leads (user_id, assistant_id, conversation_id, name, email, phone, service, status)
   values ($1, $2, $3, 'Alpha Lead', 'alpha-lead@example.com', '08012345678', 'Website', 'new') returning *`,
  [ownerA.id, assistantA.id, conversationA.id]
);
const leadB = await one(
  `insert into leads (user_id, assistant_id, conversation_id, name, email, service, status)
   values ($1, $2, $3, 'Beta Lead', 'beta-lead@example.com', 'Software', 'new') returning *`,
  [ownerB.id, assistantB.id, conversationB.id]
);

await one(
  `insert into project_enquiries
     (full_name, email, phone, service, currency, description, starting_price_amount, starting_price_currency, status, payment_status)
   values ('Plain Customer', $1, '08012345678', 'website-design', 'USD',
           'A website for a growing business.', 300, 'USD', 'Quoted', 'Unpaid') returning *`,
  [customer.email]
);

await closeDb();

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
  await login(agentGone, staffGone.user.email, staffPassword);
  await login(plain, customer.email, ownerPassword);

  /* ---------- staff personal dashboard ---------- */
  const overview = await agentAlpha("/api/staff/me/overview");
  check("representative personal dashboard loads", overview.status === 200, `${overview.status} ${overview.body.error || ""}`);
  check("dashboard shows the conversation assigned to this seat", overview.body.counts?.activeAssigned === 1, `activeAssigned=${overview.body.counts?.activeAssigned}`);
  check("dashboard counts resolved work for this seat", overview.body.counts?.resolvedTotal === 1, `resolved=${overview.body.counts?.resolvedTotal}`);
  check("dashboard counts replies in the last 7 days", overview.body.counts?.replies7d === 1, `replies=${overview.body.counts?.replies7d}`);
  check("dashboard lists the assigned conversation", (overview.body.assigned || []).some((item) => item.id === conversationA.id));
  check("dashboard activity is the representative's own", (overview.body.activity || []).length === 1 && overview.body.activity[0].action === "conversation.reply", JSON.stringify(overview.body.activity?.map((item) => item.action)));
  check("dashboard profile is scoped to the inviting business", overview.body.profile?.businessName === "Alpha Support Ltd", overview.body.profile?.businessName);

  const betaOverview = await agentBeta("/api/staff/me/overview");
  check("second representative sees no assignments from the first business", betaOverview.status === 200 && betaOverview.body.counts.activeAssigned === 0, `${betaOverview.body.counts?.activeAssigned}`);
  check("second representative sees no first-business activity", (betaOverview.body.activity || []).length === 0);

  const ownerOverview = await alpha("/api/staff/me/overview");
  check("a business owner is refused the staff overview", ownerOverview.status === 403 && ownerOverview.body.code === "NOT_STAFF", `${ownerOverview.status} ${ownerOverview.body.code || ""}`);
  const goneOverview = await agentGone("/api/staff/me/overview");
  check("an inactive seat is refused the staff overview", goneOverview.status === 403 && goneOverview.body.code === "STAFF_INACTIVE", `${goneOverview.status} ${goneOverview.body.code || ""}`);
  const plainOverview = await plain("/api/staff/me/overview");
  check("a plain customer is refused the staff overview", plainOverview.status === 403, `${plainOverview.status}`);

  /* ---------- staff profile and password ---------- */
  const profile = await agentAlpha("/api/auth/profile", {
    method: "PATCH",
    body: JSON.stringify({ fullName: "Agent Alpha Renamed", email: staffA.user.email, phone: "08099999999", country: "Nigeria", businessName: "" }),
  });
  check("representative can update their own profile", profile.status === 200 && profile.body.user?.fullName === "Agent Alpha Renamed", `${profile.status} ${profile.body.error || ""}`);
  const meAfterProfile = await agentAlpha("/api/auth/me");
  check("the profile change is saved on their own account", meAfterProfile.body.user?.fullName === "Agent Alpha Renamed");

  const wrongPassword = await agentAlpha("/api/auth/password", {
    method: "PATCH",
    body: JSON.stringify({ currentPassword: "not-the-password", newPassword: newStaffPassword, confirmPassword: newStaffPassword }),
  });
  check("a wrong current password is refused", wrongPassword.status === 400, `${wrongPassword.status}`);
  const changed = await agentAlpha("/api/auth/password", {
    method: "PATCH",
    body: JSON.stringify({ currentPassword: staffPassword, newPassword: newStaffPassword, confirmPassword: newStaffPassword }),
  });
  check("representative can change their own password", changed.status === 200, `${changed.status} ${changed.body.error || ""}`);
  const relogin = session();
  const newLogin = await login(relogin, staffA.user.email, newStaffPassword);
  check("the new password signs the representative in", newLogin.email === staffA.user.email);
  check("the old password no longer works", (await session()("/api/auth/login", { method: "POST", body: JSON.stringify({ email: staffA.user.email, password: staffPassword }) })).status === 401);

  /* ---------- lead conversion tracking ---------- */
  const leadUpdate = await alpha(`/api/leads/${leadA.id}`, { method: "PATCH", body: JSON.stringify({ status: "converted" }) });
  check("owner can move a lead to converted", leadUpdate.status === 200 && leadUpdate.body.lead?.status === "converted", `${leadUpdate.status} ${leadUpdate.body.error || ""}`);
  const leadList = await alpha("/api/leads");
  check("the converted stage is stored and listed", (leadList.body.leads || []).find((item) => item.id === leadA.id)?.status === "converted");
  const crossLead = await beta(`/api/leads/${leadA.id}`, { method: "PATCH", body: JSON.stringify({ status: "lost" }) });
  check("another business cannot change this lead", crossLead.status === 404, `${crossLead.status}`);
  const leadUnchanged = await alpha("/api/leads");
  check("the refused cross-business update changed nothing", (leadUnchanged.body.leads || []).find((item) => item.id === leadA.id)?.status === "converted");
  const invalidLead = await alpha(`/api/leads/${leadA.id}`, { method: "PATCH", body: JSON.stringify({ status: "not-a-stage" }) });
  check("an invalid lead stage is refused", invalidLead.status === 400, `${invalidLead.status}`);
  const customerLead = await plain(`/api/leads/${leadA.id}`, { method: "PATCH", body: JSON.stringify({ status: "lost" }) });
  check("a plain customer cannot change another business's lead", customerLead.status === 404, `${customerLead.status}`);
  const staffLead = await agentAlpha(`/api/leads/${leadA.id}`, { method: "PATCH", body: JSON.stringify({ status: "lost" }) });
  check("a representative cannot change the owner's lead", staffLead.status === 403, `${staffLead.status}`);

  /* ---------- marketing analytics ---------- */
  const marketing = await operator("/api/admin/marketing?days=30");
  check("operator marketing analytics loads", marketing.status === 200, `${marketing.status} ${marketing.body.error || ""}`);
  check("analytics counts the website enquiry", marketing.body.enquiries?.inRange === 1, `inRange=${marketing.body.enquiries?.inRange}`);
  check("analytics counts the quoted enquiry", marketing.body.enquiries?.quoted === 1, `quoted=${marketing.body.enquiries?.quoted}`);
  check("analytics matches the enquiry to an existing account", marketing.body.enquiries?.matchedAccounts === 1, `matched=${marketing.body.enquiries?.matchedAccounts}`);
  check("analytics counts chat leads", marketing.body.leads?.inRange === 2, `leads=${marketing.body.leads?.inRange}`);
  check("analytics counts converted leads", marketing.body.leads?.converted === 1, `converted=${marketing.body.leads?.converted}`);
  check("analytics counts new accounts", marketing.body.accounts?.inRange >= 3, `accounts=${marketing.body.accounts?.inRange}`);
  check("analytics counts website conversations", marketing.body.conversations?.website === 1 && marketing.body.conversations?.inRange === 3, `website=${marketing.body.conversations?.website} total=${marketing.body.conversations?.inRange}`);
  check("customer cannot read marketing analytics", (await plain("/api/admin/marketing")).status === 404);
  check("representative cannot read marketing analytics", (await agentAlpha("/api/admin/marketing")).status === 404);
  check("business owner cannot read operator marketing analytics", (await alpha("/api/admin/marketing")).status === 404);

  /* ---------- preserved owner isolation ---------- */
  check("representative still cannot read owner billing", (await agentAlpha("/api/usage")).status === 403);
  check("representative still cannot manage the team", (await agentAlpha("/api/staff")).status === 403);
  check("another business cannot read this business's leads", !((await beta("/api/leads")).body.leads || []).some((item) => item.id === leadA.id));
  check("the owner's lead list keeps the other business's leads out", !((await alpha("/api/leads")).body.leads || []).some((item) => item.id === leadB.id));
} catch (error) {
  console.log(`FAIL  suite crashed — ${error.message}`);
  console.log(error.stack);
  failures += 1;
} finally {
  await stopServer();
}

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
