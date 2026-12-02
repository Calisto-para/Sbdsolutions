import { query, one } from "./db.js";

/* One-time correction for accounts that were automatically placed on a Starter
 * plan (or given agent seats) without a verified plan payment.
 *
 * The rule is deliberately narrow and irreversible-safe:
 *   - only the `starter` plan is touched;
 *   - any account with a verified, successful plan payment is never touched
 *     (credit-pack payments do not count as a plan payment);
 *   - an unpaid / past-due / expired Starter row is removed;
 *   - an active or scheduled-cancel Starter row with no verified payment is
 *     returned to `unpaid` with AI disabled, so its agent seats become 0.
 *
 * The applied marker means a later registration or an in-flight checkout is
 * never swept up by a second deploy. Existing paid subscriptions keep their
 * plan, period, credits and allowances untouched.
 */

const REPAIR_KEY = "unpaid-starter-access:v1";

const VERIFIED_PLAN_PAYMENT = `
  exists (
    select 1 from payments p
     where p.user_id = s.user_id
       and p.status = 'paid'
       and coalesce(p.kind, 'plan') <> 'credits'
  )`;

export async function repairUnpaidStarterAccess() {
  try {
    const done = await one("select key from data_repairs where key = $1", [REPAIR_KEY]);
    if (done) return { skipped: true, removed: 0, revoked: 0 };

    /* Remove pending/unpaid Starter rows that were never paid for. */
    const removed = await query(
      `delete from subscriptions s
        where s.plan_id = 'starter'
          and s.status not in ('active', 'canceled')
          and not ${VERIFIED_PLAN_PAYMENT}
        returning s.user_id`
    );

    /* Bug-created active rows have no verified payment: put them back to an
       unpaid state, which zeroes the agent seats without deleting history. */
    const revoked = await query(
      `update subscriptions s
          set status = 'unpaid',
              ai_enabled = false,
              cancel_at_period_end = false,
              current_period_end = now(),
              updated_at = now()
        where s.plan_id = 'starter'
          and s.status in ('active', 'canceled')
          and not ${VERIFIED_PLAN_PAYMENT}
        returning s.user_id`
    );

    const repaired = removed.length + revoked.length;
    await query(
      "insert into data_repairs (key, repaired) values ($1, $2) on conflict (key) do nothing",
      [REPAIR_KEY, repaired]
    ).catch((error) => {
      console.error(`[repair] could not record ${REPAIR_KEY}: ${error.message}`);
    });

    if (repaired > 0) {
      console.log(
        `[repair] unpaid Starter access corrected: ${removed.length} pending removed, ${revoked.length} unverified active seats revoked`
      );
    }
    return { skipped: false, removed: removed.length, revoked: revoked.length };
  } catch (error) {
    /* A repair failure must never keep the site offline; it is retried on the
       next boot because the marker was not written. */
    console.error(`[repair] unpaid Starter repair failed: ${error.message}`);
    return { skipped: true, removed: 0, revoked: 0, error: error.message };
  }
}
