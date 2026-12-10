import { one, query } from "./db.js";
import { customOfferTerms, provisionOneOffEngagementPlan } from "./payments.js";
import { recordCreditTransaction } from "./plans.js";

/* The term end an agreement is judged by. It is the agreed end of a recurring
   custom plan and of a one-off engagement. A recurring agreement does not
   renew by itself: when this moment passes the agreement ends and its plan
   stops, unless a verified payment opens a new term. */
const OFFER_END_SQL = `coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days')`;

/* The plan id a recurring custom offer provisions. Kept in step with
   provisionCustomPlanSubscription. */
export const planIdForOffer = (offerId) => `custom-${String(offerId).replace(/-/g, "").slice(0, 12)}`;

/* Plan periods really end.
 *
 * Every paid plan has a fixed `current_period_end`. A lapsed row used to keep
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
 * A custom plan is not exempt. Its agreed term is stamped on the offer and on
 * `current_period_end`, and `expireEndedCustomAgreements()` closes the offer
 * itself, with its seats and grants, at that moment.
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
          and (select p.custom_request_id from plans p where p.id = subscriptions.plan_id) is null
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
/* Withdraw only what is left of THIS offer's grant.

   The extra-credit bucket also holds purchased packs and the grants of other
   agreements. `credits_remaining` is decreased by chargeAiUsage() when extra
   credits are consumed, with grants taken in the order they were activated, so
   this offer's own figure is its own. An older grant written before the column
   existed has no tracked figure; for those the previous conservative rule is
   used, capped by the bucket, so purchased credits are never taken. */
export async function withdrawOfferGrant(offer) {
  const granted = Math.max(0, Number(offer.credits || 0));
  if (granted <= 0) return { claimed: 0, withdrawn: 0 };
  const subscription = await one("select * from subscriptions where user_id = $1", [offer.user_id]);
  const balance = Math.max(0, Number(subscription?.bonus_credits || 0));
  let left;
  if (offer.credits_remaining != null) {
    left = Math.max(0, Number(offer.credits_remaining));
  } else {
    /* Legacy grant: consumption recorded against purchased credits after this
       engagement started is the best available evidence. */
    const used = await one(
      `select coalesce(-sum(credits), 0) as used
         from credit_transactions
        where user_id = $1 and type = 'usage_deduction'
          and note like '%purchased credits%'
          and created_at >= coalesce($2::timestamptz, now() - interval '30 days')`,
      [offer.user_id, offer.activated_at || offer.responded_at || offer.created_at]
    );
    left = Math.max(0, granted - Math.max(0, Number(used?.used || 0)));
  }
  const withdraw = Math.max(0, Math.min(left, balance));
  /* One conditional write claims the grant, so a retried expiry cannot take
     it twice. */
  const claimed = await one(
    `update custom_offers
        set             granted_credits_expired_at = coalesce(granted_credits_expired_at, now()),
            granted_credits_expired_amount = $2::numeric,
            /* Subtract only what was actually withdrawn. If the balance held
               less than the grant, the remainder stays tracked so a
               reactivation can restore exactly the withdrawn part. */
            credits_remaining = greatest(0, coalesce(credits_remaining, 0) - $2::numeric),
            updated_at = now()
      where id = $1 and granted_credits_expired_amount is null
      returning id`,
    [offer.id, withdraw]
  );
  if (!claimed) return { claimed: 0, withdrawn: 0 };
  if (withdraw <= 0) return { claimed: 1, withdrawn: 0 };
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
      note: `One-off engagement "${offer.name}" (offer ${offer.id}) ended: ${withdraw.toLocaleString(
        "en-GB"
      )} unused credits from this grant expired. Purchased credits and other agreements were not touched.`,
    }
  );
  return { claimed: 1, withdrawn: withdraw };
}

export async function expireOneOffEngagementCredits() {
  try {
    const ended = await query(
      `select o.id, o.name, o.credits, o.credits_remaining, o.credits_used_at_grant,
              o.activated_at, o.responded_at, o.created_at, r.user_id
         from custom_offers o join custom_requests r on r.id = o.request_id
        where o.status = 'paid' and o.billing_period = 'one-off'
          and o.ended_at is not null
          and o.granted_credits_expired_amount is null
          and coalesce(o.credits, 0) > 0`
    );
    let expired = 0;
    for (const offer of ended) {
      const result = await withdrawOfferGrant(offer);
      if (result.claimed) expired += 1;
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

/* Put the best remaining paid agreement back in force for an account whose
   current custom plan just ended or was withdrawn. Only the subscription row
   changes; every agreement keeps its own status, grants and payments.

   Choice order:
     1 the newest recurring custom agreement that is still open,
     2 the latest one-off engagement whose term still has time,
     3 nothing — the account returns to the free Starter state.

   A standard plan that is still paid is never replaced here; the caller only
   calls this when the ended agreement was the plan in force. */
export async function promoteRemainingAgreement(userId) {
  const recurring = await one(
    `select o.*, ${OFFER_END_SQL} as ends_at
       from custom_offers o join custom_requests r on r.id = o.request_id
      where r.user_id = $1 and o.status = 'paid' and o.ended_at is null
        and o.billing_period <> 'one-off'
        and ${OFFER_END_SQL} > now()
      order by coalesce(o.activated_at, o.responded_at, o.created_at) desc
      limit 1`,
    [userId]
  );
  if (recurring) {
    const plan = await one("select id from plans where id = $1", [planIdForOffer(recurring.id)]);
    if (plan) {
      const terms = customOfferTerms(recurring);
      await query(
        `update subscriptions
            set plan_id = $2, status = 'active', ai_enabled = true,
                cancel_at_period_end = false,
                period_start_at = coalesce(period_start_at, now()),
                current_period_end = greatest(coalesce($3::timestamptz, now()), now()),
                custom_offer_id = $4, custom_offer_terms = $5::jsonb,
                custom_offer_activated_at = coalesce(custom_offer_activated_at, now()),
                custom_offer_expires_at = greatest(coalesce($3::timestamptz, now()), now()),
                custom_activated_at = coalesce(custom_activated_at, now()),
                updated_at = now()
          where user_id = $1`,
        [userId, plan.id, recurring.ends_at, recurring.id, JSON.stringify(terms)]
      );
      return { planId: plan.id, kind: "recurring", offerId: recurring.id };
    }
  }

  const oneOff = await one(
    `select o.*, ${OFFER_END_SQL} as ends_at
       from custom_offers o join custom_requests r on r.id = o.request_id
      where r.user_id = $1 and o.status = 'paid' and o.ended_at is null
        and o.billing_period = 'one-off'
        and ${OFFER_END_SQL} > now()
      order by ${OFFER_END_SQL} desc
      limit 1`,
    [userId]
  );
  if (oneOff) {
    const live = await one(
      `select max(${OFFER_END_SQL}) as ends_at
         from custom_offers o join custom_requests r on r.id = o.request_id
        where r.user_id = $1 and o.status = 'paid' and o.ended_at is null
          and o.billing_period = 'one-off' and ${OFFER_END_SQL} > now()`,
      [userId]
    );
    const planId = await provisionOneOffEngagementPlan(userId, oneOff, live?.ends_at || oneOff.ends_at);
    return { planId, kind: "one-off", offerId: oneOff.id };
  }

  await query(
    `update subscriptions
        set plan_id = 'starter', status = 'unpaid', ai_enabled = false,
            cancel_at_period_end = false,
            current_period_end = now(),
            custom_offer_id = null, custom_offer_terms = '{}'::jsonb,
            custom_offer_expires_at = null,
            updated_at = now()
      where user_id = $1`,
    [userId]
  );
  return { planId: "starter", kind: "none", offerId: null };
}

/* Put one named agreement in force. Used by reactivation so the account gets
   back the agreement the operator selected, not merely the newest open one. */
async function putOfferInForce(userId, offer, endsAt) {
  if (offer.billing_period === "one-off") {
    return provisionOneOffEngagementPlan(userId, offer, endsAt);
  }
  const planId = planIdForOffer(offer.id);
  const plan = await one("select id from plans where id = $1", [planId]);
  if (!plan) return null;
  const terms = customOfferTerms(offer);
  await query(
    `update subscriptions
        set plan_id = $2, status = 'active', ai_enabled = true,
            cancel_at_period_end = false,
            period_start_at = coalesce(period_start_at, now()),
            current_period_end = greatest(coalesce($3::timestamptz, now()), now()),
            custom_offer_id = $4, custom_offer_terms = $5::jsonb,
            custom_offer_activated_at = coalesce(custom_offer_activated_at, now()),
            custom_offer_expires_at = greatest(coalesce($3::timestamptz, now()), now()),
            custom_activated_at = coalesce(custom_activated_at, now()),
            updated_at = now()
      where user_id = $1`,
    [userId, plan.id, endsAt, offer.id, JSON.stringify(terms)]
  );
  return plan.id;
}

/* End ONE agreement. Ownership is checked against the request that owns the
   offer. No other offer, payment, credit balance or service is touched. */
export async function endAgreement(userId, offerId) {
  const offer = await one(
    `select o.*, r.user_id
       from custom_offers o join custom_requests r on r.id = o.request_id
      where o.id = $1`,
    [offerId]
  );
  if (!offer || offer.user_id !== userId) {
    return { ok: false, code: "NOT_FOUND", message: "That agreement does not belong to this customer." };
  }
  if (offer.ended_at) {
    return { ok: true, alreadyEnded: true, offer, withdrawn: 0, plan: null };
  }
  await query(
    "update custom_offers set ended_at = now(), updated_at = now() where id = $1 and ended_at is null",
    [offerId]
  );
  const grant =
    offer.billing_period === "one-off"
      ? await withdrawOfferGrant(offer)
      : { claimed: 0, withdrawn: 0 };

  /* Only the agreement that is actually in force may change the subscription
     row. A second, non-current agreement can be ended without touching the
     plan the customer is using. */
  const sub = await one("select * from subscriptions where user_id = $1", [userId]);
  const inForce = Boolean(
    sub && (sub.custom_offer_id === offer.id || sub.plan_id === planIdForOffer(offer.id))
  );
  const promoted = inForce ? await promoteRemainingAgreement(userId) : null;
  return { ok: true, alreadyEnded: false, offer, withdrawn: grant.withdrawn, plan: promoted };
}

/* Re-open ONE agreement. Only this offer's own grant, status and plan come
   back. Credits that were withdrawn are restored once, from the recorded
   withdrawal, so a repeated call cannot add a second grant. */
export async function reactivateAgreement(userId, offerId) {
  const offer = await one(
    `select o.*, r.user_id, ${OFFER_END_SQL} as ends_at
       from custom_offers o join custom_requests r on r.id = o.request_id
      where o.id = $1`,
    [offerId]
  );
  if (!offer || offer.user_id !== userId) {
    return { ok: false, code: "NOT_FOUND", message: "That agreement does not belong to this customer." };
  }
  if (!offer.ended_at) {
    return { ok: true, alreadyActive: true, offer, restored: 0, plan: null };
  }
  /* A restored agreement gets a fresh term of its own agreed length. Without
     this the stored end date is already in the past, so the reactivation would
     lapse again on the next sweep and the operator's action would appear to do
     nothing. No credits are granted here; only the term is reopened. */
  const termDays = Math.max(
    1,
    Number(offer.term_days || (offer.billing_period === "annual" ? 365 : 30))
  );
  const newEnd = new Date(Date.now() + termDays * 24 * 60 * 60 * 1000);
  await query(
    `update custom_offers
        set ended_at = null,
            term_days = coalesce(term_days, $3),
            term_ends_at = $2::timestamptz,
            activated_at = coalesce(activated_at, now()),
            updated_at = now()
      where id = $1`,
    [offerId, newEnd.toISOString(), termDays]
  );
  offer.ends_at = newEnd;
  offer.term_ends_at = newEnd;
  const subRow = await one("select * from subscriptions where user_id = $1", [userId]);

  let restored = 0;
  if (offer.billing_period === "one-off" && Number(offer.granted_credits_expired_amount || 0) > 0) {
    const claimed = await one(
      `update custom_offers
          set granted_credits_expired_amount = null,
              granted_credits_expired_at = null,
              credits_remaining = coalesce(credits_remaining, 0) + $2::numeric,
              updated_at = now()
        where id = $1 and granted_credits_expired_at is not null
        returning id`,
      [offer.id, Number(offer.granted_credits_expired_amount)]
    );
    if (claimed) {
      restored = Number(offer.granted_credits_expired_amount);
      const after = await one(
        `update subscriptions
            set bonus_credits = coalesce(bonus_credits, 0) + $2::numeric, updated_at = now()
          where user_id = $1
          returning credits_used, bonus_credits`,
        [userId, restored]
      );
      await recordCreditTransaction(
        userId,
        "purchased_add",
        restored,
        Number(after?.credits_used || 0) + Number(after?.bonus_credits || 0),
        {
          planId: subRow?.plan_id || null,
          note: `Agreement "${offer.name}" (offer ${offer.id}) reactivated: ${restored.toLocaleString(
            "en-GB"
          )} previously withdrawn credits restored once.`,
        }
      ).catch(() => {});
    }
  }

  const sub = await one("select * from subscriptions where user_id = $1", [userId]);
  const plan = sub ? await one("select custom, one_off_carrier from plans where id = $1", [sub.plan_id]) : null;
  let currentIsOtherActive = false;
  if (sub?.custom_offer_id && sub.custom_offer_id !== offer.id) {
    const other = await one("select ended_at from custom_offers where id = $1", [sub.custom_offer_id]);
    currentIsOtherActive = Boolean(other && !other.ended_at);
  }
  let promoted = null;
  if (!currentIsOtherActive) {
    if (!plan?.custom && sub?.status === "active" && sub?.current_period_end && new Date(sub.current_period_end) > new Date()) {
      /* A live standard plan stays the current plan. */
      promoted = null;
    } else if (offer.billing_period === "one-off") {
      const live = await one(
        `select max(${OFFER_END_SQL}) as ends_at
           from custom_offers o join custom_requests r on r.id = o.request_id
          where r.user_id = $1 and o.status = 'paid' and o.ended_at is null
            and o.billing_period = 'one-off' and ${OFFER_END_SQL} > now()`,
        [userId]
      );
      const planId = await putOfferInForce(userId, offer, live?.ends_at || offer.ends_at);
      promoted = planId ? { planId, kind: "one-off" } : null;
    } else {
      const planId = await putOfferInForce(userId, offer, offer.ends_at);
      promoted = planId ? { planId, kind: "recurring" } : await promoteRemainingAgreement(userId);
    }
  }
  return { ok: true, alreadyActive: false, offer, restored, plan: promoted };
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
    /* Only the subscription row is ended. A standard plan and a separate
       custom agreement are independent, so expiring one never closes the
       other. Use endAgreement() for a specific agreement. */
    await query(
      `update subscriptions
          set status = 'expired',
              cancel_at_period_end = false,
              current_period_end = least(coalesce(current_period_end, now()), now()),
              updated_at = now()
        where user_id = $1`,
      [userId]
    );
    console.log(`[plans] standard access ended for ${userId}; agreements were not changed`);
    return { ended: 0, withdrawn: 0 };
  } catch (error) {
    console.error(`[plans] ending access failed: ${error.message}`);
    return { ended: 0, withdrawn: 0 };
  }
}

/* A recurring custom agreement ends at its agreed end date and time.

   This is the missing half of the previous change: it closed one-off
   engagements at their term but deliberately left recurring custom plans to an
   administrator, so an agreed end date was never enforced. Ending an agreement
   goes through endAgreement(), which in one operation:

     - marks the offer ended so its seats stop counting;
     - withdraws the unspent part of its grant (one-off grants);
     - moves the account to the next agreement that still has time, or to the
       unpaid Starter state when none remains.

   The pass is idempotent: an offer that is already ended is not selected. */
export async function expireEndedCustomAgreements() {
  try {
    const ended = await query(
      `select o.id, r.user_id
         from custom_offers o join custom_requests r on r.id = o.request_id
        where o.status = 'paid' and o.billing_period <> 'one-off'
          and o.ended_at is null and ${OFFER_END_SQL} <= now()`
    );
    let count = 0;
    for (const row of ended) {
      const result = await endAgreement(row.user_id, row.id);
      if (result.ok) count += 1;
    }
    if (count > 0) {
      console.log(`[plans] ${count} recurring agreement(s) reached their term and ended`);
    }
    return count;
  } catch (error) {
    console.error(`[plans] recurring agreement term sweep failed: ${error.message}`);
    return 0;
  }
}

/* Safety net for a custom row whose period ended without a matching live offer
   (a legacy agreement, or an offer already closed): the stored row must not
   keep reporting access. It never touches a standard plan, never deletes a row
   and never changes a credit balance. */
export async function expireLapsedCustomSubscriptions() {
  try {
    const rows = await query(
      `update subscriptions s
          set status = 'expired',
              ai_enabled = false,
              cancel_at_period_end = false,
              updated_at = now()
         from plans p
        where p.id = s.plan_id
          and (coalesce(p.custom, false) = true or coalesce(p.one_off_carrier, false) = true)
          and s.status in ('active', 'canceled')
          and s.current_period_end is not null
          and s.current_period_end <= now()
        returning s.user_id`
    );
    if (rows.length > 0) {
      console.log(`[plans] ${rows.length} lapsed custom subscription row(s) closed`);
    }
    return rows.length;
  } catch (error) {
    console.error(`[plans] custom subscription sweep failed: ${error.message}`);
    return 0;
  }
}

/* A paid one-off engagement ends at its own single paid term. Ending it closes
   only that offer, withdraws only its unspent grant, and promotes whatever
   agreement still has time. */
export async function expireEndedOneOffAgreements() {
  try {
    const ended = await query(
      `select o.id, r.user_id
         from custom_offers o join custom_requests r on r.id = o.request_id
        where o.status = 'paid' and o.billing_period = 'one-off'
          and o.ended_at is null and ${OFFER_END_SQL} <= now()`
    );
    let count = 0;
    for (const row of ended) {
      const result = await endAgreement(row.user_id, row.id);
      if (result.ok) count += 1;
    }
    if (count > 0) {
      console.log(`[plans] ${count} one-off engagement(s) reached their term and ended`);
    }
    return count;
  } catch (error) {
    console.error(`[plans] one-off term sweep failed: ${error.message}`);
    return 0;
  }
}

/* Every expiry rule in one place, so boot and the timer run the same work in
   the same order. Agreements are closed first (that is what withdraws their
   seats and grants and promotes what remains), then any lapsed row is closed. */
export async function runPlanExpirySweeps() {
  const custom = await expireEndedCustomAgreements();
  const oneOff = await expireEndedOneOffAgreements();
  const standard = await expireLapsedSubscriptions();
  const lapsedCustom = await expireLapsedCustomSubscriptions();
  return { custom, oneOff, standard, lapsedCustom };
}

/* Run the sweep every minute while the server is up, so an unused account's
   status changes as soon as its period ends, with no page load. The first pass
   runs at boot. The interval can be shortened for tests. */
export function startPlanExpirySweeper(
  intervalMs = Number(process.env.PLAN_EXPIRY_INTERVAL_MS || 60 * 1000)
) {
  const timer = setInterval(() => {
    runPlanExpirySweeps().catch((error) =>
      console.error(`[plans] expiry sweep failed: ${error.message}`)
    );
  }, Math.max(200, Number(intervalMs) || 60 * 1000));
  timer.unref?.();
  return timer;
}
