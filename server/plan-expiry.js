import { one, query } from "./db.js";
import { provisionOneOffEngagementPlan } from "./payments.js";
import { recordCreditTransaction } from "./plans.js";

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

export const ONE_OFF_END_SQL = `coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days')`;

/* A custom plan's due time is the agreement the customer is on, not whatever
 * `current_period_end` happens to hold. That column can be later than the
 * custom agreement (a previous plan's end, an extension bought on another
 * plan), and the operator's list then kept showing the custom plan as active
 * long after it had run out — the plan seemed never to expire.
 *
 * This expression is the single definition used by the sweep and the operator
 * list: the applied custom offer's stored term, falling back to the
 * subscription's own due time when the account carries no agreement. */
export const CUSTOM_DUE_SQL = `coalesce(
  (select coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days')
     from custom_offers o
    where o.id = s.custom_offer_id),
  s.current_period_end
)`;

/* A custom plan (monthly or annual) ends at its agreed due time, exactly like
 * a standard plan. The ordinary sweep only reads `current_period_end`; a
 * custom plan whose agreement ended earlier therefore stayed active, with its
 * credits, agents and support seats still in force. This pass closes those
 * rows and moves the stored due time back to the moment the agreement really
 * ended, so every screen and every allowance check agrees.
 *
 * One-off engagements are deliberately left to repairLapsedOneOffEngagements(),
 * which sums every engagement that still has time and must not be expired by
 * the end of an older one. */
export async function expireEndedCustomPlans() {
  try {
    const lapsed = await query(
      `update subscriptions s
          set status = 'expired',
              cancel_at_period_end = false,
              current_period_end = least(coalesce(s.current_period_end, ${CUSTOM_DUE_SQL}), ${CUSTOM_DUE_SQL}),
              updated_at = now()
         from plans p
        where p.id = s.plan_id
          and p.custom = true
          and coalesce(p.one_off_carrier, false) = false
          and s.status in ('active', 'canceled')
          and ${CUSTOM_DUE_SQL} is not null
          and ${CUSTOM_DUE_SQL} <= now()
        returning s.user_id`
    );
    if (lapsed.length > 0) {
      console.log(
        `[plans] ${lapsed.length} custom plan(s) expired — the agreed term has ended`
      );
    }
    return lapsed.length;
  } catch (error) {
    console.error(`[plans] custom plan expiry failed: ${error.message}`);
    return 0;
  }
}

/* Every paid one-off engagement has its own term on custom_offers. This pass
 * makes the subscription follow those terms:
 *
 *  - a plan row created to carry engagements (one_off_carrier) runs until the
 *    latest active engagement ends, and expires when none is left;
 *  - a legacy engagement on a lapsed subscription (created before carrier plans
 *    existed) is put in force for its remaining term.
 *
 * It is idempotent and never extends an engagement past its own end.
 */
export async function repairLapsedOneOffEngagements() {
  try {
    let repaired = 0;

    /* 1. Carrier plans: the period is exactly the latest engagement end. */
    const carriers = await query(
      `select s.user_id, s.status, s.current_period_end
         from subscriptions s join plans p on p.id = s.plan_id
        where p.one_off_carrier = true`
    );
    for (const row of carriers) {
      /* A status an operator set stays set. Without this, a still-running
         engagement term promoted an expired or past-due row back to active a
         minute later, so the decision never stuck. */
      const setByOperator = row.status === "expired" || row.status === "past_due";
      if (
        setByOperator &&
        row.current_period_end &&
        new Date(row.current_period_end) > new Date()
      ) {
        continue;
      }
      const end = await one(
        `select max(${ONE_OFF_END_SQL}) as ends_at
           from custom_offers o join custom_requests r on r.id = o.request_id
          where r.user_id = $1 and o.status = 'paid' and o.billing_period = 'one-off'`,
        [row.user_id]
      );
      const endsAt = end?.ends_at ? new Date(end.ends_at) : null;
      const live = Boolean(endsAt && endsAt.getTime() > Date.now());
      await query(
        `update subscriptions
            set current_period_end = $2::timestamptz,
                status = case when $3::boolean then 'active' else 'expired' end,
                ai_enabled = case when $3::boolean and status <> 'active' then true else ai_enabled end,
                updated_at = now()
          where user_id = $1
            and (current_period_end is distinct from $2::timestamptz
                 or status is distinct from case when $3::boolean then 'active' else 'expired' end)`,
        [row.user_id, live ? endsAt.toISOString() : new Date().toISOString(), live]
      );
    }

    /* 2. Legacy engagements: paid while the recurring plan was lapsed and not
       yet carried by a plan row. Active engagements become the current plan
       for the rest of their term; ended ones are left expired. */
    const legacy = await query(
      `select s.user_id, s.status, s.current_period_end, p.one_off_carrier
         from subscriptions s left join plans p on p.id = s.plan_id
        where s.custom_offer_id is not null
          and coalesce(s.custom_offer_terms->>'billingPeriod', '') = 'one-off'
          and coalesce(p.one_off_carrier, false) = false`
    );
    for (const row of legacy) {
      const periodOpen = Boolean(
        row.current_period_end && new Date(row.current_period_end) > new Date()
      );
      const basePaid =
        (row.status === "active" || row.status === "canceled") && periodOpen;
      /* A period that is still open is either paid or deliberately ended by an
         operator. Either way this repair must not grant it again; a live
         engagement only re-opens an account whose paid period has truly
         lapsed. */
      if (basePaid) continue;
      if ((row.status === "expired" || row.status === "past_due") && periodOpen) continue;
      /* The latest engagement that still has time on its term. */
      const offer = await one(
        `select o.* from custom_offers o join custom_requests r on r.id = o.request_id
          where r.user_id = $1 and o.status = 'paid' and o.billing_period = 'one-off'
            and ${ONE_OFF_END_SQL} > now()
          order by ${ONE_OFF_END_SQL} desc
          limit 1`,
        [row.user_id]
      );
      if (!offer) continue;
      const expires = new Date(
        offer.term_ends_at ||
          new Date(offer.activated_at || offer.responded_at || offer.created_at).getTime() +
            30 * 24 * 60 * 60 * 1000
      );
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

/* Engagement credits end with the engagement.
 *
 * A paid one-off offer grants its credits into the extra-credit bucket. That
 * grant stayed spendable forever, so an expired engagement kept paying for AI
 * even though its seats and plan access had ended. This pass withdraws what is
 * still unspent of the grant the moment the engagement's term ends, whichever
 * plan the account is on now. It never takes more than the extra-credit bucket
 * holds, because genuine purchased packs live there too, and
 * `granted_credits_expired_at` makes it run once.
 */
export async function expireOneOffEngagementCredits() {
  try {
    const ended = await query(
      `select o.id as offer_id, o.name, o.credits, o.credits_used_at_grant,
              o.activated_at, o.responded_at, o.created_at, r.user_id
         from custom_offers o join custom_requests r on r.id = o.request_id
        where o.status = 'paid' and o.billing_period = 'one-off'
          and o.granted_credits_expired_amount is null
          and coalesce(o.credits, 0) > 0
          and ${ONE_OFF_END_SQL} <= now()`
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
    /* ended_at is the durable mark: a boot-time term correction must never
       reopen an engagement the operator closed. */
    /* Every paid agreement is closed, not only one-off engagements: a custom
       monthly/annual plan keeps its due time on the offer, and leaving that
       term running would make the row read active again on the next read. */
    const ended = await query(
      `update custom_offers o
          set term_ends_at = now(),
              ended_at = coalesce(o.ended_at, now()),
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

    /* The terms are closed, so the ordinary grant expiry withdraws what is
       left of them immediately instead of waiting for the next minute. */
    const withdrawn = await expireOneOffEngagementCredits();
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
    expireEndedCustomPlans();
    repairLapsedOneOffEngagements();
    expireOneOffEngagementCredits();
  }, intervalMs);
  timer.unref?.();
  return timer;
}
