import { query, one } from "./db.js";

/* A verified, unrefunded plan payment is the only thing that proves a standard
   plan was bought. Credit-pack payments do not count as a plan payment. */
const VERIFIED_PLAN_PAYMENT_SQL = `exists (
  select 1 from payments p
   where p.user_id = s.user_id
     and p.status = 'paid'
     and coalesce(p.kind, 'plan') <> 'credits'
)`;

/* An operator who activates an account without a payment must state a reason,
   and that reason is written to the audit log. Such a grant is an explicit
   decision and is never cleared by a repair. */
const OPERATOR_GRANT_SQL = `exists (
  select 1 from audit_log a
   where a.action = 'subscription.update'
     and a.target = s.user_id::text
     and coalesce(a.meta->>'reason', '') <> ''
     and a.meta->>'status' = 'active'
)`;

/* Rows that carry a paid standard plan without any proof of payment. These are
   the rows the old table default created (`status = 'active'` and a period
   ending 30 days ahead on any INSERT). Custom plans and one-off carriers are
   excluded: their entitlement comes from the agreement and is judged by its
   term, not by a payment row. */
async function freeAccessRows(userId = null) {
  return query(
    `select s.user_id, u.email, u.full_name, u.role, s.plan_id, p.name as plan_name,
            s.status, s.current_period_end, s.ai_enabled,
            coalesce(s.bonus_credits, 0) as bonus_credits
       from subscriptions s
       join users u on u.id = s.user_id
       join plans p on p.id = s.plan_id
      where s.status in ('active', 'canceled')
        and u.role <> 'admin'
        and coalesce(p.custom, false) = false
        and coalesce(p.one_off_carrier, false) = false
        and not ${VERIFIED_PLAN_PAYMENT_SQL}
        and not ${OPERATOR_GRANT_SQL}
        ${userId ? "and s.user_id = $1" : ""}
      order by s.updated_at asc`,
    userId ? [userId] : []
  );
}

/* Clear the paid state, keep every balance. Used credits, purchased credits,
   assistants, conversations and payments are left exactly as they are. */
async function clearFreeAccess(rows) {
  if (rows.length === 0) return 0;
  await query(
    `update subscriptions s
        set status = 'unpaid',
            ai_enabled = false,
            cancel_at_period_end = false,
            current_period_end = least(coalesce(s.current_period_end, now()), now()),
            updated_at = now()
      where s.user_id = any($1::uuid[])`,
    [rows.map((row) => row.user_id)]
  );
  return rows.length;
}

/* Repair the plan state of accounts the old code left wrong.

   Runs at every boot and is safe to run again at any time:

   1. every agreement whose agreed end date has passed is ended, and its seats,
      AI and unspent grant are withdrawn in the same operation (this is the
      same sweep the minute timer uses);
   2. every standard plan row that is labelled paid but has no verified plan
      payment and no operator activation reason is returned to unpaid.

   It never touches an account with a verified payment, never touches an
   operator's explicit activation, never touches an administrator account and
   never changes a credit balance. Every row it will change is logged first,
   with the account id, the plan and the reason. */
export async function repairLegacyPlanAccess() {
  try {
    const { runPlanExpirySweeps } = await import("./plan-expiry.js");
    const sweeps = await runPlanExpirySweeps();

    const rows = await freeAccessRows();
    for (const row of rows) {
      console.log(
        `[repair] will clear paid access for ${row.user_id} (${row.email}): plan ${row.plan_id} "${row.plan_name}", status ${row.status}, no verified plan payment and no operator reason. Purchased credits (${Number(row.bonus_credits).toLocaleString("en-GB")}) are kept.`
      );
    }
    const cleared = await clearFreeAccess(rows);
    if (cleared > 0) {
      console.log(
        `[repair] cleared ${cleared} unpaid plan row(s) created without a payment; balances were not changed`
      );
    }
    return { ...sweeps, cleared };
  } catch (error) {
    console.error(`[repair] legacy plan repair failed: ${error.message}`);
    return { cleared: 0, error: error.message };
  }
}

/* Re-sync ONE account against its real payments and agreement dates.

   Safe by default: with dryRun true it changes nothing and returns the list of
   actions it would take. It is used by the admin Expiry Data action and by
   `scripts/resync-account-plans.mjs`, so the owner can fix one account without
   waiting for a boot. */
export async function resyncAccountPlans({ userId = "", email = "", dryRun = true } = {}) {
  const user = userId
    ? await one("select id, email, full_name, role from users where id = $1", [userId])
    : await one("select id, email, full_name, role from users where lower(email) = lower($1)", [email]);
  if (!user) return { ok: false, code: "NOT_FOUND", message: "No account has that id or email." };

  const actions = [];
  const offers = await query(
    `select o.id, o.name, o.billing_period,
            coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days') as ends_at,
            o.ended_at
       from custom_offers o join custom_requests r on r.id = o.request_id
      where r.user_id = $1 and o.status = 'paid' and o.ended_at is null
        and coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days') <= now()
      order by ends_at asc`,
    [user.id]
  );
  for (const offer of offers) {
    actions.push({
      action: "end-agreement",
      offerId: offer.id,
      detail: `Agreement "${offer.name}" (${offer.billing_period}) ended on its agreed date ${new Date(offer.ends_at).toISOString()}; its seats and unspent grant are withdrawn.`,
    });
  }

  const free = user.role === "admin" ? [] : await freeAccessRows(user.id);
  for (const row of free) {
    actions.push({
      action: "clear-unpaid-plan",
      planId: row.plan_id,
      detail: `Plan ${row.plan_id} "${row.plan_name}" is ${row.status} but has no verified payment and no operator reason; it becomes unpaid. Purchased credits (${Number(row.bonus_credits).toLocaleString("en-GB")}) are kept.`,
    });
  }

  /* Credit and service truth per offer, so a wrong grant is found even when
     the dates are right:
       - a declined or withdrawn offer must never hold credits or a service;
       - an offer an operator ended early must not have had its paid-for
         credits taken. Under the old rule it did, so restore them once.
     Every action names the offer and the amount. */
  const offerRows = await query(
    `select o.*, r.user_id,
            coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days') as ends_at
       from custom_offers o join custom_requests r on r.id = o.request_id
      where r.user_id = $1
      order by o.created_at asc`,
    [user.id]
  );
  for (const offer of offerRows) {
    const declined = ["declined", "rejected", "withdrawn", "cancelled", "canceled"].includes(
      String(offer.status || "").toLowerCase()
    );
    if (
      declined &&
      Number(offer.credits || 0) > 0 &&
      offer.granted_credits_expired_at == null &&
      offer.credits_retained_at == null
    ) {
      const amount = Math.max(0, Number(offer.credits_remaining ?? offer.credits ?? 0));
      actions.push({
        action: "withdraw-declined-grant",
        offerId: offer.id,
        detail: `Offer "${offer.name}" is ${offer.status}, so it must grant nothing. ${amount.toLocaleString("en-GB")} unused credits it still holds will be withdrawn; services are already closed.`,
      });
    }
    if (
      !declined &&
      offer.ended_at &&
      offer.ends_at &&
      new Date(offer.ends_at).getTime() - new Date(offer.ended_at).getTime() > 60 * 60 * 1000 &&
      Number(offer.granted_credits_expired_amount || 0) > 0 &&
      offer.credits_retained_at == null
    ) {
      const amount = Number(offer.granted_credits_expired_amount || 0);
      actions.push({
        action: "restore-early-ended-credits",
        offerId: offer.id,
        detail: `Offer "${offer.name}" was ended by an operator ${Math.max(
          1,
          Math.round((new Date(offer.ends_at) - new Date(offer.ended_at)) / (24 * 60 * 60 * 1000))
        )} day(s) before its term end, but ${amount.toLocaleString("en-GB")} of its paid-for credits were withdrawn. The rule is: early end keeps credits. They will be restored once.`,
      });
    }
  }

  const sub = await one(
    `select s.*, p.name as plan_name, coalesce(p.custom,false) as custom_plan,
            coalesce(p.one_off_carrier,false) as one_off_carrier
       from subscriptions s left join plans p on p.id = s.plan_id
      where s.user_id = $1`,
    [user.id]
  );

  /* A one-off carrier row must show the true latest live engagement end, so
     the account can never show two different end dates. */
  if (sub?.one_off_carrier) {
    const live = await one(
      `select max(coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days')) as ends_at
         from custom_offers o join custom_requests r on r.id = o.request_id
        where r.user_id = $1 and o.status = 'paid' and o.billing_period = 'one-off'
          and o.ended_at is null`,
      [user.id]
    );
    const target = live?.ends_at || null;
    const currentEnd = sub.current_period_end ? new Date(sub.current_period_end).getTime() : 0;
    if (target && Math.abs(currentEnd - new Date(target).getTime()) > 1000) {
      actions.push({
        action: "sync-carrier-period",
        detail: `The one-off carrier row shows ${new Date(sub.current_period_end).toISOString()}, but the latest live engagement ends ${new Date(target).toISOString()}. The row will use the engagement end, which is the date that governs.`,
      });
    }
  }
  if (
    sub &&
    ["active", "canceled"].includes(sub.status) &&
    sub.current_period_end &&
    new Date(sub.current_period_end) <= new Date() &&
    !sub.custom_plan &&
    !sub.one_off_carrier
  ) {
    actions.push({
      action: "expire-period",
      planId: sub.plan_id,
      detail: `Plan ${sub.plan_id} "${sub.plan_name}" passed its due time ${new Date(sub.current_period_end).toISOString()}; the row is marked expired. The plan id is kept for renewal.`,
    });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      user: { userId: user.id, email: user.email, name: user.full_name },
      actions,
      message: actions.length === 0 ? "Nothing to change. This account matches its payments and agreements." : `${actions.length} change(s) would be made. Run again with dryRun false to apply them.`,
    };
  }

  for (const action of actions.filter((item) => item.action === "end-agreement")) {
    const { endAgreement } = await import("./plan-expiry.js");
    await endAgreement(user.id, action.offerId, { reason: "term" });
  }
  {
    const { withdrawOfferGrant } = await import("./plan-expiry.js");
    for (const action of actions.filter((item) => item.action === "withdraw-declined-grant")) {
      const offer = await one(
        `select o.*, r.user_id from custom_offers o join custom_requests r on r.id = o.request_id
          where o.id = $1`,
        [action.offerId]
      );
      if (!offer || offer.granted_credits_expired_at) continue;
      await query(
        `update custom_offers
            set ended_at = coalesce(ended_at, now()), ended_reason = 'withdrawn',
                ended_early = false, updated_at = now()
          where id = $1`,
        [action.offerId]
      );
      await withdrawOfferGrant(offer);
    }
  }
  for (const action of actions.filter((item) => item.action === "restore-early-ended-credits")) {
    const offer = await one("select * from custom_offers where id = $1", [action.offerId]);
    if (!offer || offer.credits_retained_at) continue;
    const amount = Number(offer.granted_credits_expired_amount || 0);
    if (amount <= 0) continue;
    const claimed = await one(
      `update custom_offers
          set granted_credits_expired_amount = null,
              granted_credits_expired_at = null,
              credits_remaining = coalesce(credits_remaining, 0) + $2::numeric,
              credits_retained_at = now(),
              credits_retained_amount = $2::numeric,
              ended_reason = 'operator',
              updated_at = now()
        where id = $1 and credits_retained_at is null
        returning id`,
      [offer.id, amount]
    );
    if (claimed) {
      const after = await one(
        `update subscriptions
            set bonus_credits = coalesce(bonus_credits, 0) + $2::numeric, updated_at = now()
          where user_id = $1 returning credits_used, bonus_credits`,
        [user.id, amount]
      );
      const { recordCreditTransaction } = await import("./plans.js");
      await recordCreditTransaction(
        user.id,
        "purchased_add",
        amount,
        Number(after?.credits_used || 0) + Number(after?.bonus_credits || 0),
        {
          planId: sub?.plan_id || null,
          note: `Agreement "${offer.name}" (offer ${offer.id}): ${amount.toLocaleString(
            "en-GB"
          )} paid-for credits restored because an operator ended the agreement before its term. Early end keeps credits.`,
        }
      );
    }
  }
  if (actions.some((item) => item.action === "sync-carrier-period")) {
    const { syncCarrierPeriods } = await import("./plan-expiry.js");
    await syncCarrierPeriods();
  }
  if (free.length > 0) await clearFreeAccess(free);
  if (actions.some((item) => item.action === "expire-period")) {
    await query(
      `update subscriptions
          set status = 'expired', ai_enabled = false, cancel_at_period_end = false, updated_at = now()
        where user_id = $1 and status in ('active', 'canceled')
          and current_period_end is not null and current_period_end <= now()`,
      [user.id]
    );
  }
  /* Lapsed custom rows and any agreement promoted by the steps above are
     settled by the same sweep the timer uses. */
  const { runPlanExpirySweeps } = await import("./plan-expiry.js");
  await runPlanExpirySweeps();

  return {
    ok: true,
    dryRun: false,
    user: { userId: user.id, email: user.email, name: user.full_name },
    actions,
    message: actions.length === 0 ? "Nothing to change. This account matches its payments and agreements." : `${actions.length} change(s) applied.`,
  };
}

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
          and s.status not in ('active', 'canceled', 'deactivated')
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

/* One-time correction for invoices that were marked paid before their
 * entitlements were applied: a custom offer that stayed "accepted" while the
 * customer's plan never changed, or a new account whose paid invoice never
 * created its subscription. Those customers paid and received nothing, and no
 * retry could help because the invoice already read "paid".
 *
 * Only invoices the entitlement check proves were never applied are touched,
 * and the repair is idempotent (the subscription's offer marker and plan id are
 * the lock), so a customer is provisioned exactly once and no paid period is
 * granted twice. Everything it cannot prove is left for an operator, who can
 * re-apply any paid invoice from Admin → Payments. */
const ENTITLEMENT_REPAIR_KEY = "paid-invoice-entitlements:v1";

export async function repairPaidInvoiceEntitlements() {
  try {
    const done = await one("select key from data_repairs where key = $1", [ENTITLEMENT_REPAIR_KEY]);
    if (done) return { skipped: true, repaired: 0, failed: 0 };

    const { paymentEntitlementMissing, repairPaidPayment } = await import("./payments.js");
    const rows = await query(
      `select * from payments where status = 'paid' order by created_at desc limit 500`
    );

    let repaired = 0;
    const failed = [];
    for (const payment of rows) {
      try {
        if ((payment.kind || "plan") === "custom") {
          /* This backfill must never undo an operator's decision. An offer an
             administrator manually ended stays ended, and a different custom
             agreement already in force on the account is kept. An explicit
             operator action can still re-apply any invoice from Admin →
             Payments; this automatic pass only fills a real gap. */
          const offer = await one(
            `select id, ended_at, billing_period from custom_offers where payment_id = $1`,
            [payment.id]
          );
          if (offer?.ended_at) continue;
          if (offer && offer.billing_period !== "one-off") {
            const subscription = await one(
              "select custom_offer_id from subscriptions where user_id = $1",
              [payment.user_id]
            );
            if (subscription?.custom_offer_id && subscription.custom_offer_id !== offer.id) {
              const currentOffer = await one("select ended_at from custom_offers where id = $1", [
                subscription.custom_offer_id,
              ]);
              if (currentOffer && !currentOffer.ended_at) continue;
            }
          }
        }
        if (!(await paymentEntitlementMissing(payment))) continue;
        const result = await repairPaidPayment(payment);
        if (result.applied) repaired += 1;
      } catch (error) {
        failed.push(payment.reference || payment.id);
        console.error(
          `[repair] paid invoice ${payment.reference || payment.id} could not be applied: ${error.message}`
        );
      }
    }

    await query(
      "insert into data_repairs (key, repaired) values ($1, $2) on conflict (key) do nothing",
      [ENTITLEMENT_REPAIR_KEY, repaired]
    ).catch((error) => {
      console.error(`[repair] could not record ${ENTITLEMENT_REPAIR_KEY}: ${error.message}`);
    });

    if (repaired > 0) {
      console.log(`[repair] paid invoices applied to their accounts: ${repaired}`);
    }
    if (failed.length > 0) {
      console.log(
        `[repair] ${failed.length} paid invoice(s) still need an operator: ${failed.slice(0, 10).join(", ")}`
      );
    }
    return { skipped: false, repaired, failed: failed.length };
  } catch (error) {
    /* A repair failure must never keep the site offline; it is retried on the
       next boot because the marker was not written. */
    console.error(`[repair] paid-invoice entitlements repair failed: ${error.message}`);
    return { skipped: true, repaired: 0, failed: 0, error: error.message };
  }
}

/* Create the missing subscription record for an already-paid recurring custom
 * agreement.
 *
 * Why the first version of this repair found nothing in production:
 *   - every registered account already has a subscriptions row (registration
 *     creates an unpaid Starter row), so requiring "no subscription row" made
 *     the query return zero rows;
 *   - it also required the custom plan row to be flagged custom = true, but
 *     plan rows created before that column existed kept the default false;
 *   - it only accepted offer status 'paid', while an older verified payment
 *     could leave its offer status at 'accepted';
 *   - it was gated by a one-time marker, so once it ran with zero matches it
 *     never looked again.
 *
 * This version:
 *   - reads every recurring (non-one-off) offer that has a verified payment,
 *   - works from the agreement itself, not from a missing subscription row,
 *   - is idempotent through the subscription's custom_offer_id marker and the
 *     offer's own plan id, and does not run twice for the same offer,
 *   - runs on every boot, so a marker written by an earlier deploy cannot stop
 *     a later recovery (the marker is now only a count for operators),
 *   - never touches a one-off engagement, an unpaid offer, an offer an
 *     administrator ended, or an account that already carries another
 *     agreement or an active standard plan,
 *   - provisions through the same function a verified payment uses, so the
 *     plan, credits, seats, allowances and UI all come from one code path.
 */
const MISSING_CUSTOM_PLAN_KEY = "missing-custom-plan-subscriptions:v2";

/* The plan id provisionCustomPlanSubscription derives from an offer. Kept in
 * step with that function so an agreement already on the account is recognised
 * even when the old code failed to stamp custom_offer_id. */
const planIdForOffer = (offerId) => `custom-${String(offerId).replace(/-/g, "").slice(0, 12)}`;

const customPlanId = (subscription) =>
  subscription.sub_custom_plan_id || subscription.sub_custom_request_id || null;

export async function repairMissingCustomPlanSubscriptions() {
  try {
    /* Every verified recurring custom agreement, newest first, with the
       account's current subscription (if any). A payment that is paid is
       enough, even when the offer row itself still says 'accepted'. */
    const rows = await query(
      `select o.*, r.user_id,
              s.user_id as sub_user_id,
              s.plan_id as sub_plan_id,
              s.status as sub_status,
              s.current_period_end as sub_period_end,
              s.custom_offer_id as sub_offer_id,
              sp.custom as sub_custom,
              sp.custom_request_id as sub_custom_request_id,
              sp.one_off_carrier as sub_one_off_carrier
         from custom_offers o
         join custom_requests r on r.id = o.request_id
         join users u on u.id = r.user_id
         left join subscriptions s on s.user_id = r.user_id
         left join plans sp on sp.id = s.plan_id
        where u.suspended_at is null
          and o.billing_period <> 'one-off'
          and o.ended_at is null
          /* An agreement whose agreed term has passed is over. This pass runs
             on every boot, so without this check a restart would put an
             expired agreement back in force with a fresh 30-day period. */
          and coalesce(
                o.term_ends_at,
                coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days'
              ) > now()
          and (
            o.status = 'paid'
            or (o.zero_cost and o.status in ('accepted', 'paid'))
            or exists (
              select 1 from payments pay
               where pay.id = o.payment_id and pay.status = 'paid'
            )
          )
        order by r.user_id, coalesce(o.responded_at, o.created_at) desc`
    );

    const { provisionCustomPlanSubscription, customOfferTerms } = await import("./payments.js");

    let created = 0;
    const kept = [];
    const handledUsers = new Set();

    for (const offer of rows) {
      /* Only the newest eligible agreement per account is considered. An older
         offer on the same request must not overwrite the newer one. */
      if (handledUsers.has(offer.user_id)) continue;
      handledUsers.add(offer.user_id);

      const label = `${offer.user_id}:${offer.name}`;

      /* Already applied: the offer marker, or the plan derived from the offer,
         is on the account. Nothing is granted again. */
      if (offer.sub_offer_id === offer.id || offer.sub_plan_id === planIdForOffer(offer.id)) {
        kept.push({ ...offer, reason: "already applied" });
        continue;
      }

      /* The account is on a different custom agreement. Keep it: two paid
         agreements must not overwrite each other. */
      if (offer.sub_user_id && customPlanId(offer) && offer.sub_custom_request_id !== offer.request_id) {
        kept.push({ ...offer, reason: "another custom agreement is in force" });
        continue;
      }
      if (offer.sub_user_id && offer.sub_one_off_carrier) {
        kept.push({ ...offer, reason: "one-off engagement carrier is in force" });
        continue;
      }

      /* A paid standard plan stays in force. The agreement is applied
         beside it, with its own term, seats and credit grant, because the
         two run at the same time. provisionCustomPlanSubscription() keeps the
         standard row untouched when it is paid. */
      await provisionCustomPlanSubscription(offer.user_id, offer, customOfferTerms(offer));
      created += 1;
    }

    /* The marker is now a count for operators, not a lock: the pass runs on
       every boot so a record that becomes eligible later is always recovered. */
    await query(
      `insert into data_repairs (key, repaired) values ($1, $2)
       on conflict (key) do update
         set repaired = data_repairs.repaired + excluded.repaired,
             applied_at = now()`,
      [MISSING_CUSTOM_PLAN_KEY, created]
    ).catch((error) => {
      console.error(`[repair] could not record ${MISSING_CUSTOM_PLAN_KEY}: ${error.message}`);
    });

    if (created > 0) {
      console.log(`[repair] missing custom plan subscription records created: ${created}`);
    }
    if (kept.length > 0) {
      console.log(
        `[repair] ${kept.length} paid custom agreement(s) already in force: ${kept
          .slice(0, 10)
          .map((item) => `${item.name} (${item.reason})`)
          .join(", ")}`
      );
    }
    return { skipped: false, created, kept: kept.length, keptRecords: kept.map((item) => ({ userId: item.user_id, name: item.name, reason: item.reason })) };
  } catch (error) {
    console.error(`[repair] missing custom plan repair failed: ${error.message}`);
    return { skipped: true, created: 0, kept: 0, error: error.message };
  }
}
