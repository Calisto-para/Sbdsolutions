/* Re-sync ONE account against its real payments and agreement dates.

   Dry-run by default. Nothing is changed until --apply is given.

   Usage (against production, from the project folder):
     DATABASE_URL="postgres://..." node scripts/resync-account-plans.mjs --email owner@example.com
     DATABASE_URL="postgres://..." node scripts/resync-account-plans.mjs --email owner@example.com --apply

   What it does for that account only:
     - ends a custom recurring agreement or one-off agreement whose agreed end
       date has passed, withdrawing its seats, AI and unspent grant;
     - returns a standard plan labelled paid to unpaid when there is no verified
       plan payment and no operator activation reason behind it;
     - marks a standard plan expired when its paid period has passed.

   It never touches a verified payment, an operator's stated activation, an
   administrator account, or a credit balance. Running it twice changes nothing
   the second time.
*/

const args = process.argv.slice(2);
const valueOf = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] || "" : "";
};
const email = valueOf("--email");
const userId = valueOf("--userId");
const apply = args.includes("--apply");

if (!email && !userId) {
  console.error(
    "Usage: node scripts/resync-account-plans.mjs --email owner@example.com [--apply]\n" +
      "   or: node scripts/resync-account-plans.mjs --userId <uuid> [--apply]"
  );
  process.exit(2);
}

try {
  const { resyncAccountPlans } = await import("../server/plan-repair.js");
  const { closeDb, dbKind } = await import("../server/db.js");

  console.log(`[resync] database: ${dbKind() || "connecting"}`);
  console.log(`[resync] mode: ${apply ? "APPLY" : "DRY RUN (nothing will change)"}`);

  const result = await resyncAccountPlans({ email, userId, dryRun: !apply });
  if (!result.ok) {
    console.error(`[resync] ${result.message}`);
    await closeDb();
    process.exit(1);
  }

  console.log(`[resync] account: ${result.user.name} <${result.user.email}> (${result.user.userId})`);
  if (result.actions.length === 0) {
    console.log("[resync] nothing to change. This account matches its payments and agreements.");
  } else {
    for (const action of result.actions) console.log(`[resync] ${action.action}: ${action.detail}`);
  }
  console.log(`[resync] ${result.message}`);
  if (!apply) console.log("[resync] run again with --apply to make these changes.");
  await closeDb();
  process.exit(0);
} catch (error) {
  console.error(`[resync] failed: ${error.message}`);
  process.exit(1);
}
