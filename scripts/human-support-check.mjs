/* End-to-end checks for the human support queue, live countdown and
   notification events.

   The script creates two independent businesses in a throwaway database, boots
   the real server, and drives the real HTTP API as both businesses and as a
   website visitor. It uses a local database only; Firebase delivery to a real
   Android device needs credentials and a device, so that part is reported as
   unverified rather than claimed.

   Run:  node scripts/human-support-check.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-support-check-${Date.now()}`;
process.env.PORT = process.env.PORT || "3115";
process.env.NODE_ENV = "development";
process.env.ADMIN_EMAIL = "support-check-admin@example.com";
process.env.ADMIN_PASSWORD = "Str0ngPass!23";
process.env.WEBSITE_SYNC_SCHEDULER = "false";

const { spawn } = await import("node:child_process");
const bcrypt = (await import("bcryptjs")).default;
const { query, one, closeDb } = await import("../server/db.js");

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const stamp = Date.now();
const password = "Str0ngPass!23";
const hash = await bcrypt.hash(password, 10);

const accounts = {
  a: { email: `support-a-${stamp}@example.com`, name: "Acme Owner" },
  b: { email: `support-b-${stamp}@example.com`, name: "Beta Owner" },
};

let failures = 0;
const results = [];
const check = (label, ok, detail = "") => {
  results.push({ label, ok: Boolean(ok), detail: String(detail || "") });
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- apply the real schema, then seed two businesses ---------- */
const fs = (await import("node:fs")).default;
const schema = fs.readFileSync("server/schema.sql", "utf8");
for (const statement of schema
  .split(/;\s*\n/)
  .map((part) => part.trim())
  .filter(Boolean)) {
  await query(statement);
}

const seed = {};
for (const key of ["a", "b"]) {
  const user = await one(
    `insert into users (full_name, business_name, email, phone, country, password_hash, role, email_verified_at)
     values ($1, $2, $3, '', 'Nigeria', $4, 'client', now())
     on conflict (email) do update set role = 'client' returning *`,
    [accounts[key].name, `${accounts[key].name} Ltd`, accounts[key].email, hash]
  );
  await query(
    `insert into businesses (user_id, name, support_email) values ($1, $2, $3)
     on conflict (user_id) do update set name = excluded.name, support_email = excluded.support_email`,
    [user.id, `${accounts[key].name} Ltd`, accounts[key].email]
  );
  const publicKey = `${key}${stamp}`.padEnd(32, "0").slice(0, 32);
  const assistant = await one(
    `insert into assistants (user_id, name, business_description, greeting, public_key, is_active)
     values ($1, $2, 'We fix things.', 'Hi there!', $3, true) returning *`,
    [user.id, `${accounts[key].name} Assistant`, publicKey]
  );
  seed[key] = { user, assistant, publicKey };
}

/* The seeding connection must be closed before the server opens the same
   embedded database, otherwise two processes contend for one PGlite directory. */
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
  child = spawn("node", ["server/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => {
    const text = String(chunk);
    if (/error|failed/i.test(text)) process.stdout.write(`[server] ${text}`);
  });
  child.stderr.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      const data = await response.json();
      if (data.dbReady) return data;
    } catch {
      /* still starting */
    }
    await sleep(500);
  }
  throw new Error("the server did not become ready");
}

async function stopServer() {
  if (!child) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await Promise.race([exited, sleep(4000)]);
  child = null;
}

const visitor = (key) => `visitor-${key}-${stamp}`;
const widget = async (key, path, body) => {
  const response = await fetch(`${BASE}/api/widget/${key}${path}`, {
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

try {
  await startServer();

  const ownerA = session();
  const ownerB = session();
  for (const [owner, key] of [
    [ownerA, "a"],
    [ownerB, "b"],
  ]) {
    const login = await owner("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: accounts[key].email, password }),
    });
    if (login.status !== 200) throw new Error(`login failed for ${key}: ${login.status}`);
  }

  /* ---------- 1. defaults and per-business settings ---------- */
  const defaultsA = await ownerA("/api/live/support-settings");
  check(
    "default expected connection time is 5 minutes",
    defaultsA.body.settings?.expectedWaitMinutes === 5,
    `${defaultsA.body.settings?.expectedWaitMinutes}`
  );
  check(
    "default availability is available",
    defaultsA.body.settings?.availability === "available",
    defaultsA.body.settings?.availability
  );

  const saved = await ownerA("/api/live/support-settings", {
    method: "PUT",
    body: JSON.stringify({
      expectedWaitMinutes: 7,
      /* Open all day for the flow tests; the availability rules themselves are
         exercised separately below. */
      scheduleOpen: "00:00",
      scheduleClose: "23:59",
      availableDays: [0, 1, 2, 3, 4, 5, 6],
      timezone: "Africa/Lagos",
      maxWaiting: 0,
    }),
  });
  check("business saves human support settings", saved.status === 200 && saved.body.settings?.expectedWaitMinutes === 7, `HTTP ${saved.status}`);
  check(
    "opening hours stay opt-in after saving",
    saved.body.settings?.scheduleEnabled === false,
    `${saved.body.settings?.scheduleEnabled}`
  );

  /* Regression: saving settings used to enable the default 09:00-17:00 window
     silently, so an "Available" business outside those hours returned no wait
     time and the widget could not render a countdown. A closed window must only
     apply when the business turned the schedule on. */
  const pad = (value) => String(value).padStart(2, "0");
  const nowUtc = new Date();
  const closedOpen = `${pad((nowUtc.getUTCHours() + 2) % 24)}:00`;
  const closedClose = `${pad((nowUtc.getUTCHours() + 3) % 24)}:00`;
  const closedWindow = { scheduleOpen: closedOpen, scheduleClose: closedClose, timezone: "UTC", availableDays: [0, 1, 2, 3, 4, 5, 6] };

  const scheduleOn = await ownerA("/api/live/support-settings", {
    method: "PUT",
    body: JSON.stringify({ ...closedWindow, availability: "available", scheduleEnabled: true }),
  });
  check(
    "an enabled schedule closes the queue outside its hours",
    scheduleOn.body.settings?.scheduleEnabled === true,
    `${scheduleOn.body.settings?.scheduleEnabled}`
  );
  const effectiveOn = await ownerA("/api/live/support-settings");
  check(
    "owner sees why visitors would get no countdown",
    effectiveOn.body.effective?.state === "unavailable" && effectiveOn.body.effective?.reason === "schedule",
    `${effectiveOn.body.effective?.state}/${effectiveOn.body.effective?.reason}`
  );

  const scheduleOff = await ownerA("/api/live/support-settings", {
    method: "PUT",
    body: JSON.stringify({ ...closedWindow, availability: "available", scheduleEnabled: false }),
  });
  const effectiveOff = await ownerA("/api/live/support-settings");
  check(
    "the same saved hours are ignored once the schedule is off",
    scheduleOff.status === 200 && effectiveOff.body.effective?.state === "available",
    `${effectiveOff.body.effective?.state}`
  );
  const restored = await ownerA("/api/live/support-settings", {
    method: "PUT",
    body: JSON.stringify({
      availability: "available",
      expectedWaitMinutes: 7,
      scheduleEnabled: false,
      scheduleOpen: "00:00",
      scheduleClose: "23:59",
      availableDays: [0, 1, 2, 3, 4, 5, 6],
      timezone: "Africa/Lagos",
      maxWaiting: 0,
    }),
  });
  check("all-day availability restored for the visitor flow", restored.status === 200, `HTTP ${restored.status}`);

  /* The countdown and the contact form live in the served widget asset, not in
     the dashboard bundle, so the customer-facing script is checked directly. */
  const widgetResponse = await fetch(`${BASE}/widget.js`);
  const widgetAsset = await widgetResponse.text();
  const widgetCache = widgetResponse.headers.get("cache-control") || "";
  check(
    "served widget can never be reused from a stale cache",
    /no-store|no-cache/.test(widgetCache) && !/max-age=(60|300)\b/.test(widgetCache),
    widgetCache
  );
  check(
    "served widget contains the visible countdown",
    widgetAsset.includes("sbdw-count") && widgetAsset.includes("Expected waiting time"),
    `${widgetAsset.length} bytes`
  );
  check(
    "served widget keeps the wait card inside the panel",
    /\.sbdw-wait\{[^}]*max-height:calc\(100% - 168px\)/.test(widgetAsset),
    "panel-fit css"
  );
  check(
    "served widget shows one top status banner, not a stacked note",
    widgetAsset.includes("sbdw-banner") &&
      widgetAsset.includes("A representative joined the chat.") &&
      widgetAsset.includes("This conversation has been resolved.") &&
      !widgetAsset.includes("sbdw-note--team"),
    "banner markup"
  );
  /* Regression: the old build rendered a joined note under the messages while
     the server's stored notice rendered above them, so a customer saw two.
     There must be exactly one joined-notice source in the served script, and
     the filter must recognise the legacy wording already stored in old chats. */
  const joinedBannerCopies = (
    widgetAsset.match(/A representative joined the chat\./g) || []
  ).length;
  check(
    "served widget has exactly one joined notice and no second note path",
    joinedBannerCopies === 1 &&
      !widgetAsset.includes("A member of our team has joined this chat") &&
      !widgetAsset.includes("sbdw-note--team") &&
      /joined this chat/.test(widgetAsset),
    `${joinedBannerCopies} joined-notice source(s)`
  );
  check(
    "resolved widget offers a fresh conversation",
    widgetAsset.includes("Start a new conversation"),
    "new-chat button"
  );

  const defaultsB = await ownerB("/api/live/support-settings");
  check(
    "another business keeps its own settings (tenant isolation)",
    defaultsB.body.settings?.expectedWaitMinutes === 5 && defaultsB.body.settings?.timezone === "UTC",
    `${defaultsB.body.settings?.expectedWaitMinutes}/${defaultsB.body.settings?.timezone}`
  );

  const invalidWait = await ownerA("/api/live/support-settings", {
    method: "PUT",
    body: JSON.stringify({ expectedWaitMinutes: 0 }),
  });
  check("invalid expected time is rejected", invalidWait.status === 400, `HTTP ${invalidWait.status}`);

  const invalidDay = await ownerA("/api/live/support-settings", {
    method: "PUT",
    body: JSON.stringify({ availability: "on-call" }),
  });
  check("invalid availability is rejected", invalidDay.status === 400, `HTTP ${invalidDay.status}`);

  /* ---------- 2. visitor requests a human ---------- */
  const visitorA = visitor("a1");
  const started = await widget(seed.a.publicKey, "/conversation", { visitorId: visitorA });
  check("visitor starts a chat", started.status === 200 && Boolean(started.body.conversationId), `HTTP ${started.status}`);
  const conversationId = started.body.conversationId;

  const firstRequest = await widget(seed.a.publicKey, `/conversation/${conversationId}/human`, {
    visitorId: visitorA,
  });
  const waitMinutes = firstRequest.body.waitMinutes;
  const expiresAt = firstRequest.body.expiresAt;
  check("Talk to a Human creates a waiting support request", firstRequest.status === 200 && firstRequest.body.status === "human_requested", `HTTP ${firstRequest.status} ${firstRequest.body.status}`);
  check("request uses the business's expected wait", waitMinutes === 7, `${waitMinutes}`);
  check("server returns a real deadline", Boolean(expiresAt) && new Date(expiresAt).getTime() > Date.now(), expiresAt || "none");
  check(
    "waiting screen message names the wait",
    String(firstRequest.body.message || "").includes("7 minutes"),
    String(firstRequest.body.message || "").slice(0, 70)
  );

  /* ---------- 3. countdown is server-owned and survives refresh ---------- */
  const refreshOne = await widget(seed.a.publicKey, `/conversation/${conversationId}/support`);
  await sleep(1200);
  const refreshTwo = await widget(seed.a.publicKey, `/conversation/${conversationId}/support`);
  check("support status is readable after a refresh", refreshOne.status === 200 && refreshTwo.status === 200);
  check("deadline is identical after refresh (countdown cannot restart)", refreshOne.body.expiresAt === refreshTwo.body.expiresAt && refreshOne.body.expiresAt === expiresAt, `${refreshOne.body.expiresAt}`);
  check(
    "remaining time counts down",
    refreshTwo.body.remainingSeconds <= refreshOne.body.remainingSeconds && refreshTwo.body.remainingSeconds > 0,
    `${refreshOne.body.remainingSeconds} → ${refreshTwo.body.remainingSeconds}`
  );

  const secondClick = await widget(seed.a.publicKey, `/conversation/${conversationId}/human`, {
    visitorId: visitorA,
  });
  check("pressing Talk to a Human again does not restart the wait", secondClick.body.expiresAt === expiresAt, `${secondClick.body.expiresAt}`);

  /* ---------- 4. appears in the owner's queue, nowhere else ---------- */
  const summaryA = await ownerA("/api/live/summary");
  check("waiting request counted for the owning business", summaryA.body.counts?.waiting === 1, `${summaryA.body.counts?.waiting}`);
  check("summary exposes the server clock", Boolean(summaryA.body.serverNow), summaryA.body.serverNow || "");

  const summaryB = await ownerB("/api/live/summary");
  check("other business sees no waiting request", summaryB.body.counts?.waiting === 0, `${summaryB.body.counts?.waiting}`);

  const waitingList = await ownerA("/api/live/conversations?filter=waiting");
  const waitingRow = waitingList.body.conversations?.find((row) => row.id === conversationId);
  check("request appears in Waiting for human", Boolean(waitingRow), waitingList.body.conversations?.length);
  check(
    "waiting row carries deadline, expected wait and creation time",
    Boolean(waitingRow?.expiresAt) && waitingRow?.waitMinutes === 7 && Boolean(waitingRow?.requestedAt),
    `${waitingRow?.waitMinutes} min`
  );

  const foreignRead = await ownerB(`/api/live/conversations/${conversationId}`);
  check("another business cannot read the conversation", foreignRead.status === 404, `HTTP ${foreignRead.status}`);
  const foreignAccept = await ownerB(`/api/live/conversations/${conversationId}/accept`, { method: "POST" });
  check("another business cannot accept the request", foreignAccept.status === 404, `HTTP ${foreignAccept.status}`);

  /* ---------- 5. notifications ---------- */
  const centreA = await ownerA("/api/notifications");
  const humanNotes = (centreA.body.notifications || []).filter((row) => row.kind === "human_request");
  check("owner notified of the human request", humanNotes.length === 1, `${humanNotes.length}`);
  check(
    "push outcome recorded honestly without devices",
    humanNotes[0]?.pushStatus === "no-devices",
    humanNotes[0]?.pushStatus
  );
  check(
    "repeated request does not duplicate the notification",
    humanNotes.length === 1 && secondClick.status === 200,
    `${humanNotes.length}`
  );

  const diagnosis = await ownerA("/api/notifications/push/diagnostics");
  const diagnosticsText = JSON.stringify(diagnosis.body);
  check("push diagnostics reachable", diagnosis.status === 200, `HTTP ${diagnosis.status}`);
  check(
    "diagnostics never expose the service-account key",
    !/private_key|BEGIN PRIVATE KEY|client_email/i.test(diagnosticsText),
    Object.keys(diagnosis.body || {}).join(",")
  );
  check(
    "server-side push event trail exists",
    Array.isArray(diagnosis.body.events) && diagnosis.body.events.some((event) => event.kind === "human_request"),
    `${diagnosis.body.events?.length || 0} events`
  );

  const publicPush = await fetch(`${BASE}/api/push/public`).then((response) => response.json());
  check(
    "public push config contains no secret",
    !/private_key|client_email/i.test(JSON.stringify(publicPush)),
    Object.keys(publicPush || {}).join(",")
  );

  /* ---------- 6. device token ownership ---------- */
  const token = `fcm-test-token-${stamp}-abcdefghijklmnop`;
  const deviceA = await ownerA("/api/notifications/push/devices", {
    method: "POST",
    body: JSON.stringify({ token, label: "Test phone" }),
  });
  check("device registers for the owner", deviceA.status === 201 && deviceA.body.devices?.length === 1, `HTTP ${deviceA.status}`);
  const deviceB = await ownerB("/api/notifications/push/devices", {
    method: "POST",
    body: JSON.stringify({ token, label: "Test phone" }),
  });
  const devicesA = await ownerA("/api/notifications/push/diagnostics");
  check(
    "a shared device token moves to the account using it",
    deviceB.status === 201 && devicesA.body.devices?.length === 0,
    `A devices ${devicesA.body.devices?.length}`
  );
  await ownerB("/api/notifications/push/devices/remove", { method: "POST", body: JSON.stringify({ token }) });

  /* ---------- 7. accept, stop the countdown, no double accept ---------- */
  const accepted = await ownerA(`/api/live/conversations/${conversationId}/accept`, { method: "POST" });
  check("owner accepts the request", accepted.status === 200 && accepted.body.conversation?.status === "human_active", `HTTP ${accepted.status} ${accepted.body.conversation?.status}`);

  const acceptedTwice = await ownerA(`/api/live/conversations/${conversationId}/accept`, { method: "POST" });
  check("second operator cannot accept the same request", acceptedTwice.status === 409, `HTTP ${acceptedTwice.status} ${acceptedTwice.body.code || ""}`);

  const visitorView = await widget(seed.a.publicKey, `/conversation/${conversationId}`);
  const joined = (visitorView.body.messages || []).find((message) =>
    String(message.content).includes("A team member has joined the conversation")
  );
  check("visitor sees the human-connected message", Boolean(joined), joined ? "present" : "missing");
  check("visitor conversation switches to human active", visitorView.body.status === "human_active" && visitorView.body.takeover === true, visitorView.body.status);

  /* Regression: the widget used to add its own joined note on every render and
     accept/takeover wrote a new system line each time, so the notice stacked
     under later messages. Exactly one stored notice, and repeats are ignored. */
  const joinCount = (messages) =>
    (messages || []).filter((message) => String(message.content).includes("A team member has joined the conversation")).length;
  check("joined notice is stored exactly once", joinCount(visitorView.body.messages) === 1, `${joinCount(visitorView.body.messages)}`);
  const takeoverAgain = await ownerA(`/api/live/conversations/${conversationId}/takeover`, { method: "POST" });
  const afterSecondTakeover = await widget(seed.a.publicKey, `/conversation/${conversationId}`);
  check(
    "accepting or taking over again does not repeat the joined notice",
    takeoverAgain.status === 200 && joinCount(afterSecondTakeover.body.messages) === 1,
    `${joinCount(afterSecondTakeover.body.messages)}`
  );

  const dashboardDetail = await ownerA(`/api/live/conversations/${conversationId}`);
  check(
    "every dashboard message carries its stored creation time",
    (dashboardDetail.body.messages || []).length > 0 &&
      dashboardDetail.body.messages.every((message) => message.createdAt && Number.isFinite(new Date(message.createdAt).getTime())),
    `${dashboardDetail.body.messages?.length || 0} messages`
  );
  const dashboardClock = await ownerA("/api/live/summary");
  check(
    "dashboard is told the business timezone for message times",
    dashboardClock.body.timezone === "Africa/Lagos",
    dashboardClock.body.timezone || "missing"
  );

  const afterAccept = await widget(seed.a.publicKey, `/conversation/${conversationId}/support`);
  check("countdown stops on acceptance", afterAccept.body.status === "human_active" && afterAccept.body.takeover === true && afterAccept.body.remainingSeconds === null, `${afterAccept.body.status}/${afterAccept.body.remainingSeconds}`);

  const ownerReply = await ownerA(`/api/live/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ message: "Hello, this is the team. How can we help?" }),
  });
  check("human can reply inside the existing chat", ownerReply.status === 201, `HTTP ${ownerReply.status}`);
  const visitorAfterReply = await widget(seed.a.publicKey, `/conversation/${conversationId}`);
  check(
    "visitor receives the human reply",
    (visitorAfterReply.body.messages || []).some((message) => message.content.includes("this is the team")),
    "present"
  );

  /* ---------- 8. queue limit ---------- */
  await ownerA("/api/live/support-settings", {
    method: "PUT",
    body: JSON.stringify({ expectedWaitMinutes: 10, maxWaiting: 1 }),
  });
  const v2 = visitor("a2");
  const c2 = (await widget(seed.a.publicKey, "/conversation", { visitorId: v2 })).body.conversationId;
  const req2 = await widget(seed.a.publicKey, `/conversation/${c2}/human`, { visitorId: v2 });
  check("first visitor joins the queue", req2.body.status === "human_requested", req2.body.status);

  const v3 = visitor("a3");
  const c3 = (await widget(seed.a.publicKey, "/conversation", { visitorId: v3 })).body.conversationId;
  const full = await widget(seed.a.publicKey, `/conversation/${c3}/human`, { visitorId: v3 });
  check(
    "queue limit asks the next visitor for contact details instead",
    full.body.queueFull === true && full.body.contactRequired === true,
    `queueFull ${full.body.queueFull}`
  );
  const c3State = await widget(seed.a.publicKey, `/conversation/${c3}/support`);
  check(
    "queue limit does not create an over-capacity request",
    c3State.body.status === "ai_active" && c3State.body.canWait === false,
    c3State.body.status
  );

  /* ---------- 9. unavailable business: contact form, missed request ---------- */
  await ownerA("/api/live/support-settings", {
    method: "PUT",
    body: JSON.stringify({ availability: "unavailable", maxWaiting: 0 }),
  });
  const v4 = visitor("a4");
  const c4 = (await widget(seed.a.publicKey, "/conversation", { visitorId: v4 })).body.conversationId;
  const unavailable = await widget(seed.a.publicKey, `/conversation/${c4}/human`, { visitorId: v4 });
  check(
    "unavailable business asks for contact details, not a countdown",
    unavailable.body.expired === true && unavailable.body.contactRequired === true && !unavailable.body.expiresAt,
    `${unavailable.body.availability}/${unavailable.body.expiresAt}`
  );
  check(
    "unavailable message matches the required wording",
    String(unavailable.body.message || "").includes("not available to join you right now"),
    String(unavailable.body.message || "").slice(0, 60)
  );

  const missedList = await ownerA("/api/live/conversations?filter=missed");
  check(
    "expired request appears in Missed requests",
    (missedList.body.conversations || []).some((row) => row.id === c4),
    `${missedList.body.conversations?.length} missed`
  );

  const badContact = await widget(seed.a.publicKey, `/conversation/${c4}/enquiry`, {
    visitorId: v4,
    name: "Grace",
    email: "",
    phone: "",
    message: "Please call me.",
  });
  check("contact form requires an email or phone", badContact.status === 400, `HTTP ${badContact.status}`);

  const contact = await widget(seed.a.publicKey, `/conversation/${c4}/enquiry`, {
    visitorId: v4,
    name: "Grace Adeyemi",
    email: `grace-${stamp}@example.com`,
    phone: "+2348012345678",
    message: "I need help with my website.",
  });
  check("customer can leave contact details", contact.status === 201, `HTTP ${contact.status}`);

  const missedDetail = await ownerA(`/api/live/conversations/${c4}`);
  check(
    "business sees the missed request's contact details",
    missedDetail.body.conversation?.contact?.email === `grace-${stamp}@example.com` &&
      missedDetail.body.conversation?.contact?.phone === "+2348012345678" &&
      Boolean(missedDetail.body.conversation?.contactedAt),
    missedDetail.body.conversation?.contact?.email || "missing"
  );
  check(
    "missed request is not marked resolved",
    missedDetail.body.conversation?.status === "human_requested",
    missedDetail.body.conversation?.status
  );

  const centreAfterContact = await ownerA("/api/notifications");
  check(
    "owner notified that contact details were left",
    (centreAfterContact.body.notifications || []).some((row) => row.kind === "human_contact"),
    "human_contact"
  );
  check(
    "contact notification is not duplicated",
    (centreAfterContact.body.notifications || []).filter((row) => row.kind === "human_contact").length === 1,
    "1"
  );

  const foreignContact = await ownerB(`/api/live/conversations/${c4}`);
  check("contact details are hidden from other businesses", foreignContact.status === 404, `HTTP ${foreignContact.status}`);

  const acceptMissed = await ownerA(`/api/live/conversations/${c4}/accept`, { method: "POST" });
  check("a missed request can still be accepted later", acceptMissed.status === 200, `HTTP ${acceptMissed.status}`);

  /* ---------- 10. resolution ---------- */
  const resolved = await ownerA(`/api/live/conversations/${c4}/resolve`, { method: "POST" });
  const resolvedList = await ownerA("/api/live/conversations?filter=resolved");
  check(
    "resolved requests move to the Resolved view",
    resolved.status === 200 && (resolvedList.body.conversations || []).some((row) => row.id === c4),
    `HTTP ${resolved.status}`
  );

  /* ---------- 10a. owner resolution reaches the customer widget ---------- */
  const resolvedWidget = await widget(seed.a.publicKey, `/conversation/${c4}`);
  check(
    "customer widget shows the same resolved status as the dashboard",
    resolvedWidget.body.status === "resolved",
    resolvedWidget.body.status
  );
  const resolveLines = (resolvedWidget.body.messages || []).filter((message) =>
    String(message.content).includes("This conversation has been resolved")
  );
  check("resolution is written once in the transcript", resolveLines.length === 1, `${resolveLines.length}`);
  const resolvedAgain = await ownerA(`/api/live/conversations/${c4}/resolve`, { method: "POST" });
  const afterResolvedAgain = await widget(seed.a.publicKey, `/conversation/${c4}`);
  const resolveLinesAgain = (afterResolvedAgain.body.messages || []).filter((message) =>
    String(message.content).includes("This conversation has been resolved")
  );
  check(
    "resolving again does not duplicate the final status",
    resolvedAgain.status === 200 && resolveLinesAgain.length === 1,
    `${resolveLinesAgain.length}`
  );
  const resolvedHumanList = await ownerA("/api/live/conversations?filter=human");
  check(
    "a resolved conversation leaves Active human chats",
    !(resolvedHumanList.body.conversations || []).some((row) => row.id === c4),
    `${resolvedHumanList.body.conversations?.length || 0} active`
  );
  check(
    "dashboard records who resolved it",
    (resolvedList.body.conversations || []).find((row) => row.id === c4)?.resolvedBy === "owner",
    (resolvedList.body.conversations || []).find((row) => row.id === c4)?.resolvedBy || "missing"
  );

  /* ---------- 10b. customer ends the conversation ---------- */
  const v6 = visitor("a6");
  const c6 = (await widget(seed.a.publicKey, "/conversation", { visitorId: v6 })).body.conversationId;
  await widget(seed.a.publicKey, `/conversation/${c6}/human`, { visitorId: v6 });
  await ownerA(`/api/live/conversations/${c6}/accept`, { method: "POST" });
  await ownerA(`/api/live/conversations/${c6}/messages`, {
    method: "POST",
    body: JSON.stringify({ message: "We are on it." }),
  });

  const ended = await widget(seed.a.publicKey, `/conversation/${c6}/end`, {});
  check(
    "customer ending the chat resolves it on the server",
    ended.status === 200 && ended.body.status === "resolved" && ended.body.resolvedBy === "customer",
    `${ended.status} ${ended.body.resolvedBy || ""}`
  );
  const endedDetail = await ownerA(`/api/live/conversations/${c6}`);
  check(
    "dashboard immediately reads the customer-ended status",
    endedDetail.body.conversation?.status === "resolved" && endedDetail.body.conversation?.resolvedBy === "customer",
    `${endedDetail.body.conversation?.status}/${endedDetail.body.conversation?.resolvedBy}`
  );
  const endLines = (endedDetail.body.messages || []).filter((message) =>
    String(message.content).includes("The customer ended this conversation")
  );
  check("customer-ended history is written once", endLines.length === 1, `${endLines.length}`);
  const resolvedAfterEnd = await ownerA("/api/live/conversations?filter=resolved");
  const humanAfterEnd = await ownerA("/api/live/conversations?filter=human");
  check(
    "customer-ended chat moves into Resolved and leaves Active human chats",
    (resolvedAfterEnd.body.conversations || []).some((row) => row.id === c6) &&
      !(humanAfterEnd.body.conversations || []).some((row) => row.id === c6),
    `${resolvedAfterEnd.body.conversations?.length || 0} resolved`
  );
  const endNotes = await ownerA("/api/notifications");
  check(
    "owner notified once that the customer ended the chat",
    (endNotes.body.notifications || []).filter((row) => row.kind === "conversation_ended" && row.conversationId === c6).length === 1,
    "conversation_ended"
  );

  const endedTwice = await widget(seed.a.publicKey, `/conversation/${c6}/end`, {});
  const endedDetailTwice = await ownerA(`/api/live/conversations/${c6}`);
  const endLinesTwice = (endedDetailTwice.body.messages || []).filter((message) =>
    String(message.content).includes("The customer ended this conversation")
  );
  const endNotesTwice = await ownerA("/api/notifications");
  check(
    "ending twice stays resolved without duplicate history or notification",
    endedTwice.status === 200 &&
      endedTwice.body.already === true &&
      endLinesTwice.length === 1 &&
      (endNotesTwice.body.notifications || []).filter((row) => row.kind === "conversation_ended" && row.conversationId === c6).length === 1,
    `${endLinesTwice.length} lines`
  );

  /* A resolved chat is history: asking for a person again must not reopen it,
     and starting a new chat produces a genuinely new conversation. */
  const humanOnResolved = await widget(seed.a.publicKey, `/conversation/${c6}/human`, { visitorId: v6 });
  check(
    "a resolved conversation is not silently reopened",
    humanOnResolved.status === 409,
    `HTTP ${humanOnResolved.status}`
  );
  const restarted = await widget(seed.a.publicKey, "/conversation", { visitorId: v6 });
  check(
    "requesting human support again starts a new conversation",
    restarted.status === 200 && restarted.body.conversationId && restarted.body.conversationId !== c6,
    `${String(restarted.body.conversationId).slice(0, 8)} vs ${String(c6).slice(0, 8)}`
  );
  const restartedHuman = await widget(seed.a.publicKey, `/conversation/${restarted.body.conversationId}/human`, { visitorId: v6 });
  check(
    "the new conversation can request a human independently",
    restartedHuman.status === 200 && restartedHuman.body.status === "human_requested",
    `${restartedHuman.status} ${restartedHuman.body.status}`
  );

  /* ---------- 11. real countdown expiry (server clock, not the browser) ---------- */
  await ownerA("/api/live/support-settings", {
    method: "PUT",
    body: JSON.stringify({ availability: "available", expectedWaitMinutes: 1, maxWaiting: 0 }),
  });
  const v5 = visitor("a5");
  const c5 = (await widget(seed.a.publicKey, "/conversation", { visitorId: v5 })).body.conversationId;
  const shortWait = await widget(seed.a.publicKey, `/conversation/${c5}/human`, { visitorId: v5 });
  check("one-minute wait accepted for the expiry test", shortWait.body.waitMinutes === 1, `${shortWait.body.waitMinutes}`);
  console.log("… waiting for the one-minute expected time to elapse");
  await sleep(62000);
  const expired = await widget(seed.a.publicKey, `/conversation/${c5}/support`);
  check(
    "countdown expires on the server deadline",
    expired.body.expired === true && expired.body.contactRequired === true,
    `expired ${expired.body.expired} remaining ${expired.body.remainingSeconds}`
  );
  const missedAfterExpiry = await ownerA("/api/live/conversations?filter=missed");
  check(
    "timed-out request becomes a missed request",
    (missedAfterExpiry.body.conversations || []).some((row) => row.id === c5),
    `${missedAfterExpiry.body.conversations?.length} missed`
  );
  const missedNote = await ownerA("/api/notifications");
  check(
    "owner alerted once about the timed-out request",
    (missedNote.body.notifications || []).filter((row) => row.kind === "human_missed" && row.conversationId === c5).length === 1,
    "human_missed"
  );
  check(
    "customer can still continue waiting after expiry",
    expired.body.canWait === true,
    `${expired.body.canWait}`
  );

  /* ---------- Previous Chats navigation is read-only ----------
     Reading history or listing previous chats must never end, resolve or
     replace the active conversation. These checks drive the same read-only
     endpoints the widget calls when it opens the history list. */
  const navVisitor = visitor("nav");
  const navStart = await widget(seed.b.publicKey, "/conversation", { visitorId: navVisitor });
  const navId = navStart.body.conversationId;
  check("navigation: a new conversation starts", Boolean(navId), `${navStart.status}`);

  const navSent = await widget(seed.b.publicKey, "/chat", {
    message: "Hello, this is the active conversation.",
    conversationId: navId,
    visitorId: navVisitor,
    clientMessageId: `nav-msg-${stamp}`,
  });
  check(
    "navigation: the active conversation accepts messages",
    navSent.body.conversationId === navId,
    `${navSent.body.conversationId}`
  );

  const listBefore = await widget(seed.b.publicKey, `/visitor/${navVisitor}/conversations`);
  check(
    "navigation: Previous Chats lists the active conversation as open",
    listBefore.body.open?.id === navId,
    `${listBefore.body.open?.id || "none"}`
  );
  const navLive = await widget(seed.b.publicKey, `/conversation/${navId}`);
  check(
    "navigation: opening Previous Chats leaves the conversation active",
    navLive.body.status === "ai_active",
    navLive.body.status
  );

  /* Open the same conversation the way the widget does (a full read), several
     times, exactly like viewing a past chat and coming back. */
  for (let i = 0; i < 5; i += 1) {
    const read = await widget(seed.b.publicKey, `/conversation/${navId}`);
    const support = await widget(seed.b.publicKey, `/conversation/${navId}/support`);
    if (read.status !== 200 || support.status !== 200) {
      check("navigation: repeated reads succeed", false, `${read.status}/${support.status}`);
      break;
    }
  }
  const afterReads = await widget(seed.b.publicKey, `/conversation/${navId}`);
  check(
    "navigation: repeated history reads never end the active conversation",
    afterReads.body.status === "ai_active",
    afterReads.body.status
  );

  /* Returning to the active chat keeps the same id instead of creating one. */
  const listAgain = await widget(seed.b.publicKey, `/visitor/${navVisitor}/conversations`);
  check(
    "navigation: returning restores the exact same conversation id",
    listAgain.body.open?.id === navId,
    `${listAgain.body.open?.id}`
  );
  check(
    "navigation: no new conversation is created by navigating",
    (listAgain.body.conversations || []).length === 1,
    `${(listAgain.body.conversations || []).length}`
  );

  /* A human-support conversation survives the same navigation. */
  const navHuman = await widget(seed.b.publicKey, `/conversation/${navId}/human`, {
    visitorId: navVisitor,
  });
  check("navigation: human request accepted", navHuman.body.status === "human_requested", navHuman.body.status);
  const navHumanState = await widget(seed.b.publicKey, `/conversation/${navId}`);
  check(
    "navigation: human request is stored and readable",
    navHumanState.body.status === "human_requested",
    `${navHuman.body.status}/${navHumanState.body.status}`
  );
  const navListHuman = await widget(seed.b.publicKey, `/visitor/${navVisitor}/conversations`);
  const humanRow = await widget(seed.b.publicKey, `/conversation/${navId}`);
  check(
    "navigation: a waiting human conversation stays active and open",
    humanRow.body.status === "human_requested",
    humanRow.body.status
  );
  check(
    "navigation: Previous Chats offers the waiting conversation for return",
    navListHuman.body.open?.id === navId,
    `${navListHuman.body.open?.id || "none"}`
  );

  /* Deliberate customer end still works, and a resolved chat is read-only. */
  const deliberateEnd = await widget(seed.b.publicKey, `/conversation/${navId}/end`, { visitorId: navVisitor });
  check(
    "navigation: deliberate customer end still resolves the conversation",
    deliberateEnd.body.status === "resolved",
    `${deliberateEnd.body.status}`
  );
  const navResolvedList = await widget(seed.b.publicKey, `/visitor/${navVisitor}/conversations`);
  check(
    "navigation: a resolved conversation is not offered as the open chat",
    navResolvedList.body.open?.id !== navId,
    `${navResolvedList.body.open?.id || "none"}`
  );
  const sendAfterEnd = await widget(seed.b.publicKey, "/chat", {
    message: "Trying to continue a closed chat",
    conversationId: navId,
    visitorId: navVisitor,
    clientMessageId: `nav-ended-${stamp}`,
  });
  check(
    "navigation: a resolved conversation stays read-only",
    sendAfterEnd.status === 409 && sendAfterEnd.body.code === "CONVERSATION_ENDED",
    `${sendAfterEnd.status}/${sendAfterEnd.body.code}`
  );

  /* The served widget itself must not end anything on navigation. `/end` is
     only ever called by the explicit New chat / End chat handlers. */
  const widgetSource = fs.readFileSync("server/widget-embed.js", "utf8");
  const viewFn = widgetSource.slice(
    widgetSource.indexOf("function viewConversation"),
    widgetSource.indexOf("function loadConversation")
  );
  check(
    "navigation: opening a previous conversation never calls an end endpoint",
    !viewFn.includes("endRemotely") && !viewFn.includes("/end"),
    "viewConversation"
  );
  check(
    "navigation: there is an explicit way back to the active chat",
    widgetSource.includes("Back to chat") && widgetSource.includes("function exitView"),
    "back button"
  );
  check(
    "navigation: reopening the widget clears a stale history view",
    /if \(state\.viewing\) state\.viewing = null;/.test(widgetSource),
    "showPanel"
  );
  check(
    "navigation: New chat never ends a conversation from the history view",
    /if \(state\.viewing\) \{\s*exitView\(\);\s*return;/.test(widgetSource),
    "newChatButton"
  );
} catch (error) {
  console.log(`FAIL harness — ${error.message}`);
  failures += 1;
} finally {
  await stopServer();
}

console.log("");
console.log(`${results.filter((row) => row.ok).length}/${results.length} checks passed`);
if (failures) console.log(`${failures} failure(s)`);
await new Promise((resolve) => setTimeout(resolve, 300));
process.exit(failures ? 1 : 0);
