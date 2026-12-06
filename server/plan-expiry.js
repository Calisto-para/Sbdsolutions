import { one, query } from "./db.js";
import { ONE_OFF_TERM_DAYS, provisionOneOffEngagementPlan } from "./payments.js";

/* Plan periods really end.
 *
 * Every paid plan has a fixed `current_period_end`. Until now a lapsed row kept
 * `status = 'active'` forever: the account looked valid on the operator lists,
 * the usage screen still reported the plan's agents and monthly credits, and
 * buying the same plan again was refused as "you are already on this plan".
 *
 * This sweep moves a row whose paid period has passed to `expired` as soon as
 * it happens (and for every already-lapsed account on boot). It does not delete
 * anything: the assistants, knowledge base, conversations, purchased credits,
 * plan id and payments are kept, and a verified payment puts the account back
 * on an active period. Allowances are already refused by subscriptionIsPaid()
 * and subscriptionEntitlement(); this makes the stored status tell the same
 * truth so every screen and report agrees.
 */

export async function expireLapsedSubscriptions() {
  try {
    const lapsed = await query(
      `update subscriptions
          set status = 'expired',
              cancel_at_period_end = false,
              updated_at = now()
        where status in ('active', 'canceled')
          and current_period_end is not null
          and current_period_end <= now()
        returning user_id`
    );
    if (lapsed.length > 0) {
      console.log(`[plans] ${lapsed.length} subscription(s) expired — the paid period has ended`);
    }
    return lapsed.length;
  } catch (error) {
    /* A sweep failure must never keep the site offline; the next pass retries. */
    console.error(`[plans] expiry sweep failed: ${error.message}`);
    return 0;
  }
}

/* Paid one-off engagements that were accepted while the recurring plan was
 * expired used to grant nothing: the account stayed expired, with no AI and no
 * seats, after the customer had paid. This pass puts those engagements in
 * force as the current plan for the rest of their term. Recent engagements are
 * activated for their remaining days; ones whose 30-day term is already over
 * are left expired. Idempotent: a promoted engagement is active and skipped.
 */
export async function repairLapsedOneOffEngagements() {
  try {
    const rows = await query(
      `select user_id, status, current_period_end, custom_offer_activated_at,
              custom_offer_expires_at, custom_offer_terms, custom_offer_id
         from subscriptions
        where custom_offer_id is not null
          and coalesce(custom_offer_terms->>'billingPeriod', '') = 'one-off'`
    );
    let repaired = 0;
    for (const row of rows) {
      const basePaid =
        (row.status === "active" || row.status === "canceled") &&
        row.current_period_end &&
        new Date(row.current_period_end) > new Date();
      if (basePaid) continue;
      const offer = await one(
        "select * from custom_offers where id = $1 and status = 'paid'",
        [row.custom_offer_id]
      );
      if (!offer) continue;
      const terms = row.custom_offer_terms || {};
      const activated =
        row.custom_offer_activated_at || terms.activatedAt || offer.responded_at || offer.created_at;
      const expires = row.custom_offer_expires_at
        ? new Date(row.custom_offer_expires_at)
        : new Date(new Date(activated).getTime() + ONE_OFF_TERM_DAYS * 24 * 60 * 60 * 1000);
      if (!(expires.getTime() > Date.now())) continue;
      await provisionOneOffEngagementPlan(row.user_id, offer, expires.toISOString());
      repaired += 1;
    }
    if (repaired > 0) {
      console.log(`[plans] ${repaired} paid one-off engagement(s) applied as the current plan`);
    }
    return repaired;
  } catch (error) {
    console.error(`[plans] one-off engagement repair failed: ${error.message}`);
    return 0;
  }
}

/* Run the sweep every minute while the server is up, so an unused account's
   status changes as soon as its period ends. The first pass runs at boot. */
export function startPlanExpirySweeper(intervalMs = 60 * 1000) {
  const timer = setInterval(
    () => expireLapsedSubscriptions(),
    intervalMs
  );
  timer.unref?.();
  return timer;
}
