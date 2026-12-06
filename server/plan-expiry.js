import { query } from "./db.js";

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

/* Run the sweep hourly while the server is up. The first pass runs at boot. */
export function startPlanExpirySweeper(intervalMs = 60 * 60 * 1000) {
  const timer = setInterval(
    () => expireLapsedSubscriptions(),
    intervalMs
  );
  timer.unref?.();
  return timer;
}
