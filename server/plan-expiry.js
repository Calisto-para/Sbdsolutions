import { one, query } from "./db.js";
import { provisionOneOffEngagementPlan } from "./payments.js";
import { recordCreditTransaction } from "./plans.js";
import { stopWhatsappChannel, stopWhatsappIfUnpaid } from "./whatsapp.js";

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
 *
 * A custom plan is exempt: its agreement is the entitlement and it stays
 * active until an administrator manually expires it.
 */

export async function expireLapsedSubscriptions() {
  try {
    /* Every stored status that can still carry access is covered, not only
       'active' and 'canceled'. Rows written as 'paid', 'past_due' or any other
       legacy label kept their plan id, its credit limit and its seats after
       the due time because the sweep never looked at them. An already lapsed
       row is left untouched, so the pass stays idempotent. */
    const lapsed = await query(
      `update subscriptions
          set status = 'expired',
              cancel_at_period_end = false,
              updated_at = now()
        where status not in ('expired', 'unpaid', 'pending')
          and current_period_end is not null
          and current_period_end <= now()
          and coalesce((select p.custom from plans p where p.id = subscriptions.plan_id), false) = false
        returning user_id`
    );
    /* The shared stop reaches WhatsApp too. One expiry sweep stops every
       service, not only the website side. */
    for (const row of lapsed) {
      await stopWhatsappIfUnpaid(row.user_id, "The paid plan period ended.");
    }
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

/* Engagement credits end with the engagement.
 *
 * A paid one-off offer grants its credits into the extra-credit bucket. That
 * grant stayed spendable forever, so an engagement the operator closed kept
 * paying for AI even though its seats and plan access had ended. This pass
 * withdraws what is still unspent of the grant of every ended engagement,
 * whichever plan the account is on now. It never takes more than the
 * extra-credit bucket holds, because genuine purchased packs live there too,
 * and `granted_credits_expired_at` makes it run once.
 */
export async function expireOneOffEngagementCredits() {
  try {
    const ended = await query(
      `select o.id as offer_id, o.name, o.credits, o.credits_used_at_grant,
              o.activated_at, o.responded_at, o.created_at, r.user_id
         from custom_offers o join custom_requests r on r.id = o.request_id
        where o.status = 'paid' and o.billing_period = 'one-off'
          and o.ended_at is not null
          and o.granted_credits_expired_amount is null
          and coalesce(o.credits, 0) > 0`
    );
    let expired = 0;
    for (const offer of ended) {
      const subscription = await one(
        `select * from subscriptions where user_id = $1`,
        [offer.user_id]
      );
      const granted = Math.max(0, Number(offer.credits || 0));
      /* Never take more than the extra-credit bucket actually holds: the same
         bucket also carries genuine purchased packs. */
      const balance = Math.max(0, Number(subscription?.bonus_credits || 0));
      /* What the grant itself paid for. The ledger records purchased-credit
         consumption separately from the plan's monthly usage, so a busy month
         on the plan can no longer make a grant look spent and let its credits
         survive the due time. Spending before the grant arrived is not counted,
         and an older ledger with no split is treated as nothing spent: the
         credits belong to the engagement and end with it. */
      const used = await one(
        `select coalesce(-sum(credits), 0) as used
           from credit_transactions
          where user_id = $1
            and type = 'usage_deduction'
            and note like '%purchased credits%'
            and created_at >= coalesce($2::timestamptz, now() - interval '30 days')`,
        [offer.user_id, offer.activated_at || offer.responded_at || offer.created_at]
      );
      const consumed = Math.max(0, Number(used?.used || 0));
      const withdraw = Math.max(0, Math.min(granted - consumed, balance));

      /* Claim the grant in one conditional write: a concurrent pass cannot
         withdraw it twice, and the recorded amount makes it final. */
      const claimed = await one(
        `update custom_offers
            set granted_credits_expired_at = coalesce(granted_credits_expired_at, now()),
                granted_credits_expired_amount = $2::numeric,
                updated_at = now()
          where id = $1 and granted_credits_expired_amount is null
          returning id`,
        [offer.offer_id, withdraw]
      );
      if (!claimed) continue;
      if (!(withdraw > 0)) continue;

      const after = await one(
        `update subscriptions
            set bonus_credits = greatest(0, coalesce(bonus_credits, 0) - $2::numeric),
                updated_at = now()
          where user_id = $1
          returning credits_used, bonus_credits`,
        [offer.user_id, withdraw]
      );
      await recordCreditTransaction(
        offer.user_id,
        "monthly_expiry",
        -withdraw,
        Number(after?.credits_used || 0) + Number(after?.bonus_credits || 0),
        {
          planId: subscription?.plan_id || null,
          note: `One-off engagement "${offer.name}" ended: ${withdraw.toLocaleString(
            "en-GB"
          )} unused granted credits expired.`,
        }
      );
      expired += 1;
    }
    if (expired > 0) {
      console.log(`[plans] ${expired} ended one-off engagement(s) had their granted credits expire`);
    }
    return expired;
  } catch (error) {
    console.error(`[plans] one-off credit expiry failed: ${error.message}`);
    return 0;
  }
}

/* End an account's plan now.
 *
 * Marking a subscription expired used to change only the status column. A
 * paid one-off engagement kept its own, still-running term, so the
 * engagement repair promoted the row back to active on the next sweep and the
 * customer kept the plan, the seats and the granted credits. An explicit
 * expiry must end everything that is still running with it:
 *
 *  - every live engagement term is closed at this moment;
 *  - the paid period is closed, so the shared entitlement check refuses
 *    access at once;
 *  - the unspent part of each grant is withdrawn straight away.
 *
 * A later verified payment re-opens the plan as usual; this only ends what
 * the operator ended.
 */
export async function endSubscriptionNow(userId) {
  if (!userId) return { ended: 0, withdrawn: 0 };
  try {
    /* ended_at is the durable mark: an operator's closure of an engagement
       must stick. Every paid agreement is closed: the offer is marked ended,
       so its seats stop counting and its granted credits are withdrawn.
       Term dates are left alone; they are metadata only. */
    const ended = await query(
      `update custom_offers o
          set ended_at = coalesce(o.ended_at, now()),
              updated_at = now()
         from custom_requests r
        where r.id = o.request_id
          and r.user_id = $1
          and o.status = 'paid'`,
      [userId]
    );

    await query(
      `update subscriptions
          set status = 'expired',
              cancel_at_period_end = false,
              current_period_end = least(coalesce(current_period_end, now()), now()),
              custom_offer_expires_at = least(coalesce(custom_offer_expires_at, now()), now()),
              updated_at = now()
        where user_id = $1`,
      [userId]
    );

    /* The agreements are closed, so the grant expiry withdraws what is
       left of their grants immediately instead of waiting for the next pass. */
    const withdrawn = await expireOneOffEngagementCredits();
    await stopWhatsappChannel(userId, "The plan was ended by the operator.");
    console.log(
      `[plans] access ended for ${userId}: ${ended.length} engagement(s) closed, ${withdrawn} grant(s) withdrawn`
    );
    return { ended: ended.length, withdrawn };
  } catch (error) {
    console.error(`[plans] ending access failed: ${error.message}`);
    return { ended: 0, withdrawn: 0 };
  }
}

/* Run the sweep every minute while the server is up, so an unused account's
   status changes as soon as its period ends. The first pass runs at boot. */
export function startPlanExpirySweeper(intervalMs = 60 * 1000) {
  const timer = setInterval(() => {
    expireLapsedSubscriptions();
  }, intervalMs);
  timer.unref?.();
  return timer;
}
