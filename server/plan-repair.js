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

/* Ended engagement credits that the first expiry rule mis-settled.
 *
 * That first rule summed every usage deduction since an offer was activated,
 * which also counted the plan's own monthly usage, so a 1,000-credit grant
 * could look fully spent while its credits were still in the balance. It then
 * recorded "0 withdrawn" and the grant became final, so the credits kept
 * working after the engagement's due time.
 *
 * This repair reopens those settled-at-zero grants once so the corrected
 * expiry withdraws what is left. A grant that really was fully used settles
 * at zero again in that same pass and is not touched a second time.
 */
const ENDED_ENGAGEMENT_CREDITS_KEY = "ended-engagement-credits:v2";

export async function repairEndedEngagementCredits() {
  try {
    const done = await one("select key from data_repairs where key = $1", [ENDED_ENGAGEMENT_CREDITS_KEY]);
    if (done) return { skipped: true, reopened: 0 };

    /* Reopen ended grants that were settled without withdrawing anything. */
    const reopened = await query(
      `update custom_offers
          set granted_credits_expired_at = null,
              granted_credits_expired_amount = null
        where status = 'paid' and billing_period = 'one-off'
          and coalesce(credits, 0) > 0
          and granted_credits_expired_amount = 0
          and granted_credits_expired_at > now() - interval '120 days'
        returning id`
    );

    await query(
      "insert into data_repairs (key, repaired) values ($1, $2) on conflict (key) do nothing",
      [ENDED_ENGAGEMENT_CREDITS_KEY, reopened.length]
    ).catch((error) => {
      console.error(`[repair] could not record ${ENDED_ENGAGEMENT_CREDITS_KEY}: ${error.message}`);
    });

    if (reopened.length > 0) {
      console.log(`[repair] ended engagement credits: ${reopened.length} grant(s) reopened for expiry`);
    }
    return { skipped: false, reopened: reopened.length };
  } catch (error) {
    console.error(`[repair] ended engagement credit repair failed: ${error.message}`);
    return { skipped: true, reopened: 0, error: error.message };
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
