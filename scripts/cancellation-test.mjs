/* Quick test for cancellation/reactivation functionality.
   The database directory must be set BEFORE db.js is imported: it reads
   PGLITE_DIR when the module loads, so a static import silently used the
   default directory and failed whenever another process held it. */
const PGLITE_DIR = `/tmp/sbd-cancel-test-${Date.now()}`;
process.env.PGLITE_DIR = PGLITE_DIR;
process.env.PORT = "3116";
process.env.NODE_ENV = "development";

const { query, one, closeDb } = await import("../server/db.js");
const {
  cancelService,
  cancelServiceImmediately,
  reactivateService,
  isServiceBlocked,
  blockedServices,
  isAiServiceAvailable,
  SERVICE_WEBSITE_AI,
  SERVICE_WHATSAPP_AI,
} = await import("../server/cancellation.js");
const { currentPlan } = await import("../server/plans.js");

const fs = await import("node:fs");
const schema = fs.readFileSync("server/schema.sql", "utf8");
for (const statement of schema.split(/;\s*\n/).map(p => p.trim()).filter(Boolean)) {
  await query(statement);
}

// Create a test user
const user = await one(
  `insert into users (full_name, business_name, email, password_hash, role)
   values ($1, $2, $3, $4, 'client') returning *`,
  ["Test User", "Test Business", `test-${Date.now()}@example.com`, "$2a$10$test"]
);

await query(
  `insert into subscriptions (user_id, plan_id, status, current_period_end)
   values ($1, 'starter', 'active', now() + interval '30 days')`,
  [user.id]
);

const passed = [];
const failed = [];

function check(label, ok, detail = "") {
  if (ok) passed.push(label);
  else failed.push(`${label}${detail ? ` (${detail})` : ""}`);
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
}

/* Test 1: a scheduled cancellation stops renewal but keeps the paid period.
   It must NOT block the service before the period ends. */
await cancelService(user.id, SERVICE_WEBSITE_AI, { notify: false });
const scheduled = await one("select cancel_at_period_end, status from subscriptions where user_id = $1", [user.id]);
check("Scheduled cancellation stops renewal", scheduled.cancel_at_period_end === true, `${scheduled.cancel_at_period_end}`);
check("Scheduled cancellation records the canceled status", scheduled.status === "canceled", scheduled.status);
check("Scheduled cancellation does not block the paid service", (await isServiceBlocked(user.id, SERVICE_WEBSITE_AI)) === false);
check("Scheduled cancellation keeps AI available until period end", (await isAiServiceAvailable(user.id, SERVICE_WEBSITE_AI)) === true);

// Test 2: an immediate cancellation blocks the service now.
await cancelServiceImmediately(user.id, SERVICE_WEBSITE_AI, { notify: false });
const blocked = await isServiceBlocked(user.id, SERVICE_WEBSITE_AI);
check("Immediate cancellation blocks the service", blocked === true, `${blocked}`);

// Test 3: Check blocked services list
const services = await blockedServices(user.id);
check("blockedServices returns the canceled service", services.includes(SERVICE_WEBSITE_AI), `${services}`);

// Test 4: Check AI service availability
const available = await isAiServiceAvailable(user.id, SERVICE_WEBSITE_AI);
check("isAiServiceAvailable returns false for blocked service", available === false, `${available}`);

// Test 5: Reactivate service
await reactivateService(user.id, SERVICE_WEBSITE_AI, { notify: false });
check("Reactivate website_ai service", true);

// Test 6: Verify service is no longer blocked
const unblocked = await isServiceBlocked(user.id, SERVICE_WEBSITE_AI);
check("isServiceBlocked returns false after reactivation", unblocked === false, `${unblocked}`);

// Test 7: Check AI service is available again
const reAvailable = await isAiServiceAvailable(user.id, SERVICE_WEBSITE_AI);
check("isAiServiceAvailable returns true after reactivation", reAvailable === true, `${reAvailable}`);

// Test 8: Cancel whatsapp service immediately
await cancelServiceImmediately(user.id, SERVICE_WHATSAPP_AI, { notify: false });
check("Cancel whatsapp_ai service", true);

// Test 9: Both services can be blocked independently
const whatsappBlocked = await isServiceBlocked(user.id, SERVICE_WHATSAPP_AI);
const websiteBlocked = await isServiceBlocked(user.id, SERVICE_WEBSITE_AI);
check("WhatsApp service is blocked", whatsappBlocked === true, `${whatsappBlocked}`);
check("Website service is not blocked (reactivated)", websiteBlocked === false, `${websiteBlocked}`);

// Test 10: Reactivate WhatsApp
await reactivateService(user.id, SERVICE_WHATSAPP_AI, { notify: false });
const bothUnblocked = await blockedServices(user.id);
check("Both services unblocked after reactivation", bothUnblocked.length === 0, `${bothUnblocked}`);

// Test 11: Unknown service throws error
try {
  await cancelService(user.id, "unknown_service");
  check("Unknown service throws error", false, "should have thrown");
} catch (e) {
  check("Unknown service throws error", e.message.includes("Unknown service"), e.message);
}

// Cleanup
await closeDb();
console.log("\n" + `${passed.length}/${passed.length + failed.length} tests passed`);
if (failed.length) {
  console.log(`${failed.length} failure(s):`);
  failed.forEach(f => console.log(`  - ${f}`));
  process.exit(1);
}
