import { one, query } from "./db.js";
import {
  activatePayment,
  autoRenewChargeSupported,
  chargeStoredAuthorization,
  checkProviderPayment,
  newReference,
  onlineProvider,
  providerSaysPaid,
  verifyOnlinePayment,
} from "./payments.js";
import { createNotification } from "./notify.js";

/* Optional automatic monthly renewal.
 *
 * Safety rules, all enforced here:
 *   - OFF unless the customer explicitly opted in (subscriptions.auto_renew).
 *   - Only ever charges a provider authorisation token saved from a verified
 *     card payment. No raw card data exists on the server.
 *   - The charge is verified with the provider again before anything happens.
 *   - Credits and the new period are allocated only by activatePayment(), i.e.
 *     only after that independent verification.
 *   - A retried sweep reuses the same pending invoice (and its provider
 *     reference), so one period cannot be charged or credited twice.
 *   - A failure notifies the customer and administrator, keeps the old period
 *     intact, and never allocates credits.
 */

const RENEWAL_RETRY_MINUTES = 30;

async function notifyRenewalFailure(userId, message, paymentId = "") {
  const dedupeKey = paymentId ? `renewal-failed:${paymentId}` : `renewal-failed:${userId}:${new Date().toISOString().slice(0, 10)}`;
  try {
    await createNotification({
      userId,
      kind: "payment",
      level: "critical",
      title: "Automatic renewal failed",
      body: `${message} Your current access is unchanged and no credits were added. Renew manually or update your payment method.`,
      link: "/dashboard?tab=usage",
      dedupeKey,
      emailSubject: "Automatic renewal failed — SBD Solutions",
      emailText: [
        "We could not renew your Website AI Assistant subscription automatically.",
        message,
        "No credits were added and your current period was not changed. You can renew manually from the dashboard.",
      ].join("\n"),
      pushBody: "Automatic renewal failed. No credits were added.",
      tag: `sbd-renewal-failed-${userId}`,
    });

    const admins = await query("select id from users where role = 'admin'");
    for (const admin of admins) {
      await createNotification({
        userId: admin.id,
        kind: "payment",
        level: "warning",
        title: "Customer auto-renewal failed",
        body: message,
        link: "/admin?tab=payments",
        dedupeKey: `${dedupeKey}:admin:${admin.id}`,
        emailSubject: "Customer automatic renewal failed",
        emailText: `An automatic renewal failed. ${message}`,
        pushBody: "A customer automatic renewal failed.",
        tag: `sbd-admin-renewal-failed-${userId}`,
      });
    }
  } catch (error) {
    console.error(`[renewals] failure notification failed: ${error.message}`);
  }
}

/* Claim due subscriptions one at a time. The attempt stamp means two server
   instances cannot renew the same account at the same moment. */
export async function claimDueRenewals(limit = 10) {
  const candidates = await query(
    `select s.user_id
       from subscriptions s
       join plans p on p.id = s.plan_id
      where s.auto_renew = true
        /* An ended period is marked expired by the expiry sweep; auto-renew is
           still the way back in, because the customer explicitly opted in. */
        and s.status in ('active', 'expired')
        and s.renewal_authorization <> ''
        and p.custom = false
        and p.price > 0
        and s.cancel_at_period_end = false
        and s.current_period_end <= now()
        and (s.renewal_attempt_at is null
             or s.renewal_attempt_at < now() - interval '30 minutes')
      order by s.current_period_end asc
      limit $1`,
    [Math.max(1, Math.min(50, Number(limit) || 10))]
  );

  const claimed = [];
  for (const candidate of candidates) {
    const row = await one(
      `update subscriptions s
          set renewal_attempt_at = now(), updated_at = now()
         from plans p
        where p.id = s.plan_id
          and s.user_id = $1
          and s.auto_renew = true
          and s.status in ('active', 'expired')
          and s.renewal_authorization <> ''
          and p.custom = false
          and p.price > 0
          and s.cancel_at_period_end = false
          and s.current_period_end <= now()
          and (s.renewal_attempt_at is null
               or s.renewal_attempt_at < now() - interval '30 minutes')
        returning s.user_id, s.plan_id, s.renewal_authorization, s.renewal_provider,
                  p.name as plan_name, p.price as plan_price, p.currency as plan_currency,
                  p.credit_limit, p.underlying_cost, p.token_limit`,
      [candidate.user_id]
    );
    if (row) claimed.push(row);
  }
  return claimed;
}

async function ensureRenewalInvoice(subscription) {
  const open = await one(
    `select * from payments
      where user_id = $1 and plan_id = $2 and kind = 'plan' and status = 'pending'
      order by created_at desc limit 1`,
    [subscription.user_id, subscription.plan_id]
  );
  if (open) return open;

  return one(
    `insert into payments
       (user_id, plan_id, kind, amount, currency, base_amount_usd, base_currency,
        status, method, description, reference, charged_amount, token_limit, underlying_cost, provider)
     values ($1, $2, 'plan', $3, $4, $3, 'USD',
             'pending', $5, $6, $7, $3, $8, $9, $5)
     returning *`,
    [
      subscription.user_id,
      subscription.plan_id,
      Number(subscription.plan_price),
      subscription.plan_currency || "USD",
      onlineProvider(),
      `${subscription.plan_name} automatic renewal`,
      newReference(),
      subscription.token_limit ?? 0,
      subscription.underlying_cost == null ? null : Number(subscription.underlying_cost),
    ]
  );
}

async function renewOne(subscription) {
  if (!autoRenewChargeSupported()) {
    const message = "Automatic renewal is not available with the configured payment provider.";
    await query(
      "update subscriptions set renewal_last_error = $2, updated_at = now() where user_id = $1",
      [subscription.user_id, message]
    );
    await notifyRenewalFailure(subscription.user_id, message);
    return "failed";
  }

  const user = await one("select email from users where id = $1", [subscription.user_id]);
  if (!user?.email) {
    await notifyRenewalFailure(subscription.user_id, "The account has no billing email address.");
    return "failed";
  }

  const payment = await ensureRenewalInvoice(subscription);
  if (!payment) {
    await notifyRenewalFailure(subscription.user_id, "A renewal invoice could not be created.");
    return "failed";
  }

  let charged;
  try {
    charged = await chargeStoredAuthorization({
      payment,
      email: user.email,
      authorizationCode: subscription.renewal_authorization,
    });
  } catch (error) {
    await query(
      "update subscriptions set renewal_last_error = $2, updated_at = now() where user_id = $1",
      [subscription.user_id, String(error.message || error).slice(0, 400)]
    );
    await notifyRenewalFailure(subscription.user_id, error.message || "The card charge failed.", payment.id);
    return "failed";
  }

  if (!charged.paid) {
    const message = "The saved card was not charged successfully.";
    await query(
      "update subscriptions set renewal_last_error = $2, updated_at = now() where user_id = $1",
      [subscription.user_id, message]
    );
    await notifyRenewalFailure(subscription.user_id, message, payment.id);
    return "failed";
  }

  /* Independent verification: ask the provider about the transaction and check
     the amount/currency against the invoice before anything is allocated. */
  let verified;
  try {
    verified = await verifyOnlinePayment(payment);
  } catch (error) {
    await notifyRenewalFailure(
      subscription.user_id,
      "The charge was made but could not be verified yet. The team has been notified and will reconcile it.",
      payment.id
    );
    return "failed";
  }
  if (!providerSaysPaid(verified)) {
    await notifyRenewalFailure(subscription.user_id, "The provider did not confirm the renewal payment.", payment.id);
    return "failed";
  }
  const check = checkProviderPayment(payment, verified);
  if (!check.ok) {
    await notifyRenewalFailure(subscription.user_id, check.error, payment.id);
    return "failed";
  }

  const activated = await activatePayment(payment, { method: onlineProvider() });
  await query(
    `update payments set provider_reference = $2, provider = $3
      where id = $1 and coalesce(provider_reference, '') = ''`,
    [payment.id, String(verified.providerReference || ""), onlineProvider()]
  );
  await query(
    "update subscriptions set renewal_last_error = '', updated_at = now() where user_id = $1",
    [subscription.user_id]
  );
  return activated ? "renewed" : "already";
}

/* Run one pass. Exposed for tests and for the scheduler. */
export async function runDueRenewals(limit = 10) {
  const due = await claimDueRenewals(limit);
  const result = { attempted: due.length, renewed: 0, failed: 0, already: 0 };
  for (const subscription of due) {
    try {
      const outcome = await renewOne(subscription);
      if (outcome === "renewed") result.renewed += 1;
      else if (outcome === "already") result.already += 1;
      else result.failed += 1;
    } catch (error) {
      result.failed += 1;
      console.error(`[renewals] ${subscription.user_id} failed: ${error.message}`);
      await notifyRenewalFailure(subscription.user_id, "Automatic renewal failed unexpectedly.");
    }
  }
  return result;
}

export function startAutoRenewSweeper(intervalMs = 60 * 60 * 1000) {
  const tick = () =>
    runDueRenewals().catch((error) => console.error(`[renewals] sweep failed: ${error.message}`));
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  setTimeout(tick, 45000).unref?.();
  return timer;
}
