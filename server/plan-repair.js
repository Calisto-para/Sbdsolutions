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

/* Create the missing subscription row for an existing custom plan record.
 *
 * A custom plan record can exist without a subscription row: the plan row
 * and the paid offer are recorded, but the account was never provisioned
 * (for example the payment was verified before the account existed, or the
 * provisioning write failed). Such a record is invisible in Admin ->
 * Subscriptions because that list reads subscription rows.
 *
 * This pass provisions the agreement through the same code path a
 * verified payment uses, so the record appears and the management
 * controls (activate, expire, reactivate) work on it.
 * Idempotent: it only touches requests that have no subscription row,
 * and the subscription's custom_offer_id marker keeps a double run
 * from granting twice.
 */
const MISSING_CUSTOM_PLAN_KEY = "missing-custom-plan-subscriptions:v1";

export async function repairMissingCustomPlanSubscriptions() {
  try {
    const done = await one("select key from data_repairs where key = $1", [MISSING_CUSTOM_PLAN_KEY]);
    if (done) return { skipped: true, created: 0 };

    const reqs = await query(
      `select r.id, r.user_id
         from custom_requests r
        where exists (
            select 1 from plans p
             where p.custom = true and p.custom_request_id = r.id
          )
          and not exists (
            select 1 from subscriptions s where s.user_id = r.user_id
          )
        order by r.created_at`
    );

    const { provisionCustomPlanSubscription, customOfferTerms } = await import("./payments.js");
    let created = 0;
    for (const req of reqs) {
      const offer = await one(
        `select * from custom_offers
          where request_id = $1
            and status = 'paid'
            and billing_period <> 'one-off'
          order by created_at desc
          limit 1`,
        [req.id]
      );
      if (!offer) continue;
      await provisionCustomPlanSubscription(req.user_id, offer, customOfferTerms(offer));
      created += 1;
    }

    await query(
      "insert into data_repairs (key, repaired) values ($1, $2) on conflict do nothing",
      [MISSING_CUSTOM_PLAN_KEY, created]
    ).catch((error) => {
      console.error(`[repair] could not record ${MISSING_CUSTOM_PLAN_KEY}: ${error.message}`);
    });

    if (created > 0) {
      console.log(`[repair] missing custom plan subscription rows created: ${created}`);
    }
    return { skipped: false, created };
  } catch (error) {
    console.error(`[repair] missing custom plan repair failed: ${error.message}`);
    return { skipped: true, created: 0, error: error.message };
  }
}
