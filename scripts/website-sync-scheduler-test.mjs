/* Regression test: the automatic website knowledge scheduler must start a due
   account by itself, and a failing account must not stop future runs.

   It uses the real scheduler, the real claim query and a real crawl against a
   local fixture website, on a throwaway PGlite database. No HTTP server and no
   session are needed.

     node scripts/website-sync-scheduler-test.mjs

   Exit code 0 means every check passed. */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "sbd-scheduler-test-"));

process.chdir(ROOT);
process.env.NODE_ENV = "development";
process.env.PGLITE_DIR = path.join(WORK, "pg");
process.env.WEBSITE_SYNC_ALLOW_PRIVATE = "true";
process.env.WEBSITE_SYNC_SCHEDULER = "true";
process.env.WEBSITE_SYNC_URL = "";

const { query, one } = await import(path.join(ROOT, "server/db.js"));
const {
  claimDueAccounts,
  runWebsiteSync,
  startWebsiteSyncScheduler,
  stopWebsiteSyncScheduler,
} = await import(path.join(ROOT, "server/website-sync.js"));

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail: String(detail || "") });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

/* ---------- fixture website ---------- */
const FIXTURE_PORT = Number(process.env.FIXTURE_PORT || 3211);
const FIXTURE = `http://127.0.0.1:${FIXTURE_PORT}`;
const PAGE = `<!doctype html><html><head><title>Acme Widgets — Home</title>
<meta name="description" content="Acme Widgets builds industrial widgets"></head>
<body><main><h1>Acme Widgets</h1><p>Acme Widgets designs and manufactures industrial widgets
for workshops across the UK. We install and service every widget we sell.</p></main></body></html>`;

const fixture = http.createServer((req, res) => {
  const p = (req.url || "/").split("?")[0].replace(/\/$/, "") || "/";
  if (p === "/robots.txt") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("User-agent: *\nAllow: /\n");
  }
  if (p === "/sitemap.xml") {
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end(
      `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${FIXTURE}/</loc></url></urlset>`
    );
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(PAGE);
});
await new Promise((resolve) => fixture.listen(FIXTURE_PORT, "127.0.0.1", resolve));

/* ---------- database ---------- */
const schema = fs.readFileSync(path.join(ROOT, "server/schema.sql"), "utf8");
for (const statement of schema.split(/;\s*\n/)) {
  if (statement.trim()) await query(statement);
}

async function createAccount(label, { paid = true } = {}) {
  const email = `${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;
  const user = await one(
    `insert into users (full_name, business_name, email, password_hash, email_verified_at)
     values ('Scheduler Test', 'Acme Widgets', $1, 'x', now()) returning id`,
    [email]
  );
  if (paid) {
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
       values ($1, 'starter', 'active', true, now() + interval '30 days')`,
      [user.id]
    );
  }
  const url = paid ? FIXTURE : "https://this-host-does-not-resolve.invalid";
  await query(
    `insert into website_sync_settings (user_id, website_url, enabled, interval_hours, next_sync_at)
     values ($1, $2, true, 24, now() - interval '5 minutes')`,
    [user.id, url]
  );
  return user.id;
}

const settings = (userId) =>
  one(
    `select next_sync_at, locked_at, last_status, last_run_at, last_success_at, last_error
       from website_sync_settings where user_id = $1`,
    [userId]
  );

try {
  /* ---------- 1. a due account is claimed, then a run moves the schedule ---------- */
  const dueUser = await createAccount("due");
  const claimed = await claimDueAccounts(2);
  check("a due account is claimed", claimed.includes(dueUser), `${claimed.length} claimed`);
  const afterClaim = await settings(dueUser);
  check("the claim is recorded in the database", Boolean(afterClaim.locked_at), String(afterClaim.locked_at));
  await query("update website_sync_settings set locked_at = null, last_status = 'pending' where user_id = $1", [dueUser]);

  /* ---------- 2. the scheduler itself fires without anyone pressing Sync now ---------- */
  const startedAt = new Date();
  startWebsiteSyncScheduler();
  let schedulerRow = null;
  const waitUntil = Date.now() + 120000;
  while (Date.now() < waitUntil) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    schedulerRow = await settings(dueUser);
    if (schedulerRow.last_success_at) break;
  }
  const scheduledRun = await one(
    "select trigger, status from website_sync_runs where user_id = $1 order by started_at desc limit 1",
    [dueUser]
  );
  check(
    "the scheduler runs a due account by itself",
    Boolean(schedulerRow?.last_success_at) && scheduledRun?.trigger === "schedule" && scheduledRun?.status === "succeeded",
    `took ${Math.round((Date.now() - startedAt.getTime()) / 1000)}s, run ${scheduledRun?.trigger || "none"}/${scheduledRun?.status || "none"}, next ${schedulerRow?.next_sync_at || "none"}`
  );
  check(
    "the next scheduled time moves forward after a run",
    schedulerRow?.next_sync_at && new Date(schedulerRow.next_sync_at).getTime() > Date.now() + 60 * 60 * 1000,
    String(schedulerRow?.next_sync_at)
  );

  /* ---------- 3. a failing account is recorded and retried, and does not block others ---------- */
  const brokenUser = await createAccount("broken", { paid: true });
  await query(
    "update website_sync_settings set website_url = $2 where user_id = $1",
    [brokenUser, "https://this-host-does-not-resolve.invalid"]
  );
  const failingRun = await runWebsiteSync(brokenUser, { trigger: "schedule", claimed: true }).then(
    () => null,
    (error) => error
  );
  const brokenRow = await settings(brokenUser);
  const brokenRunRow = await one(
    "select status, error from website_sync_runs where user_id = $1 order by started_at desc limit 1",
    [brokenUser]
  );
  check(
    "a failed run is reported as failed",
    brokenRow.last_status === "failed" && Boolean(brokenRow.last_error) && brokenRunRow?.status === "failed",
    `${String(brokenRow.last_error).slice(0, 60)} | run ${brokenRunRow?.status || "none"}`
  );
  check(
    "a failed run still moves the next attempt forward",
    brokenRow.next_sync_at && new Date(brokenRow.next_sync_at).getTime() > Date.now() + 30 * 60 * 1000,
    String(brokenRow.next_sync_at)
  );
  check("a failed run releases its lock", brokenRow.locked_at === null, String(brokenRow.locked_at));

  /* A second due account is still claimed while the broken one waits for its
     retry, so one customer's error cannot stop another customer's sync. */
  const otherUser = await createAccount("other");
  const claimedAfterFailure = await claimDueAccounts(3);
  check(
    "one account's failure does not stop other accounts",
    claimedAfterFailure.includes(otherUser),
    `${claimedAfterFailure.length} claimed after the failure`
  );

  /* An error before the run starts (no paid plan) must also release the lock and
     move the next attempt forward, or the account is stuck in "running". */
  const lapsedUser = await createAccount("lapsed", { paid: false });
  const before = await settings(lapsedUser);
  const lapsedError = await runWebsiteSync(lapsedUser, { trigger: "schedule", claimed: true }).then(
    () => null,
    (error) => error
  );
  const lapsedRow = await settings(lapsedUser);
  const lapsedRun = await one(
    "select status from website_sync_runs where user_id = $1 order by started_at desc limit 1",
    [lapsedUser]
  );
  check(
    "a run that cannot start is shown as failed on the dashboard",
    lapsedRun?.status === "failed" && lapsedRow.last_status === "failed",
    `run ${lapsedRun?.status || "none"}, settings ${lapsedRow.last_status}`
  );
  check("a run that cannot start reports an error", Boolean(lapsedError), String(lapsedError?.message || "").slice(0, 80));
  check(
    "a run that cannot start releases its lock",
    lapsedRow.locked_at === null,
    `locked_at ${lapsedRow.locked_at} (was ${before.locked_at})`
  );
  check(
    "a run that cannot start moves the next attempt forward",
    lapsedRow.next_sync_at && new Date(lapsedRow.next_sync_at).getTime() > new Date(before.next_sync_at).getTime(),
    `${before.next_sync_at} -> ${lapsedRow.next_sync_at}`
  );
  void failingRun;
} finally {
  stopWebsiteSyncScheduler();
  fixture.close();
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log("Failures:");
  for (const item of failed) console.log(` - ${item.name}${item.detail ? ` (${item.detail})` : ""}`);
  process.exitCode = 1;
}
