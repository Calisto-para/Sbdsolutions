/* Quick test for cancellation/reactivation functionality */
import { query, one, closeDb } from "../server/db.js";
import { cancelService, reactivateService, isServiceBlocked, blockedServices, isAiServiceAvailable, SERVICE_WEBSITE_AI, SERVICE_WHATSAPP_AI } from "../server/cancellation.js";
import { currentPlan } from "../server/plans.js";

const PGLITE_DIR = `/tmp/sbd-cancel-test-${Date.now()}`;
process.env.PGLITE_DIR = PGLITE_DIR;
process.env.PORT = "3116";
process.env.NODE_ENV = "development";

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

// Test 1: Block website_ai service
await cancelService(user.id, SERVICE_WEBSITE_AI, { notify: false });
check("Cancel website_ai service", true);

// Test 2: Check if service is blocked
const blocked = await isServiceBlocked(user.id, SERVICE_WEBSITE_AI);
check("isServiceBlocked returns true for canceled service", blocked === true, `${blocked}`);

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

// Test 8: Cancel whatsapp service
await cancelService(user.id, SERVICE_WHATSAPP_AI, { notify: false });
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
