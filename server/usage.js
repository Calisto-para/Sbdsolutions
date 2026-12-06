import { one, query } from "./db.js";
import {
  creditBreakdown,
  currentPlan,
  subscriptionIsPaid,
  totalCreditAllowance,
  usageFor,
} from "./plans.js";
import { createNotification } from "./notify.js";
import { env } from "./env.js";

/* Website AI usage monitoring.
 *
 * The only metered allowance is SBD AI credits (monthly plan credits plus
 * purchased credits). There is deliberately NO unique-visitor/customer limit:
 * a business may serve any number of different website visitors, and only the
 * remaining credits pause chargeable AI replies.
 *
 * Warnings are generated from the actual recorded usage, stored once per
 * billing period and threshold, and never repeat for the same period.
 */

/* The 5% threshold is intentionally not enabled yet: its meaning (5% consumed
   or 5% remaining) is still awaiting sign-off. 50/75/100 are confirmed. */
export const THRESHOLDS = [50, 75, 100];

const percentOf = (used, limit) => {
  if (!limit || limit <= 0) return 0;
  return Math.min(100, Math.round((Number(used || 0) / limit) * 100));
};

/* The exact copy the product agreed for each threshold. */
export function warningText(threshold) {
  const table = {
    50: "You have used 50% of your SBD AI credits for this billing period.",
    75: "You have used 75% of your SBD AI credits. Consider upgrading or buying extra credits before they run out.",
    100: "You have reached your SBD AI credit allowance. Billable AI replies are paused until you renew, upgrade or buy extra credits.",
  };
  return table[threshold] || "";
}

export function warningMeta(threshold) {
  return {
    kind: "credits",
    threshold,
    level: threshold >= 100 ? "critical" : threshold >= 75 ? "warning" : "notice",
    title:
      threshold === 100
        ? "SBD AI credits exhausted"
        : `SBD AI credits at ${threshold}%`,
    body: warningText(threshold),
  };
}

/* Highest threshold crossed for a percentage (0 when still comfortable). */
export function reachedThreshold(percent) {
  let reached = 0;
  for (const threshold of THRESHOLDS) if (percent >= threshold) reached = threshold;
  return reached;
}

const periodKey = (date) => new Date(date || Date.now()).toISOString().slice(0, 10);

export async function usageOverview(userId) {
  const { subscription, plan } = await currentPlan(userId);
  const counts = await usageFor(userId);
  /* Only a paid period grants the plan's monthly credits and its agent seats.
     An expired period keeps the plan on record for renewal but reports none
     of its allowance as available. Purchased credits are a separate balance
     and are still shown. */
  const paid = subscriptionIsPaid(subscription);
  const purchasedCredits = Math.max(0, Number(subscription?.bonus_credits || 0));
  const creditAllowance = paid ? totalCreditAllowance(plan, subscription) : purchasedCredits;
  const breakdown = creditBreakdown(plan, subscription);
  /* `credits_used` can be negative when an upgrade carried unused monthly
     credits forward. That is available balance, never negative consumption,
     so the dashboard reports consumed credits clamped at zero and shows the
     carried-forward amount as part of what is still available. */
  const creditsUsed = Math.max(0, Number(subscription.credits_used || 0));
  const carriedForward = breakdown.carriedForward;
  const displayAllowance = creditAllowance == null ? null : creditAllowance + carriedForward;
  const creditsPercent = displayAllowance == null ? 0 : percentOf(creditsUsed, displayAllowance);

  const credits = {
    used: creditsUsed,
    allowance: displayAllowance,
    planAllowance: paid ? breakdown.planAllowance : 0,
    /* Credits bought on top of the plan or granted by a custom offer. They
       never expire and are never reset by a renewal; shown separately. */
    purchased: breakdown.purchased,
    /* Unused monthly credits carried into this period by an upgrade. */
    carriedForward,
    monthlyRemaining: paid ? breakdown.monthlyRemaining : 0,
    purchasedRemaining: breakdown.purchasedRemaining,
    remaining:
      creditAllowance == null
        ? null
        : paid
          ? breakdown.remaining
          : breakdown.purchasedRemaining,
    percent: creditsPercent,
    unlimited: paid && creditAllowance == null,
    exhausted: creditAllowance != null && Number(subscription.credits_used || 0) >= creditAllowance,
  };

  return {
    plan: plan
      ? {
          id: plan.id,
          name: plan.name,
          price: Number(plan.price),
          currency: plan.currency || "USD",
          custom: Boolean(plan.custom && plan.custom_request_id),
          customExpiresAt: plan.custom_request_id ? subscription.current_period_end : null,
          assistantLimit: paid ? assistantLimitForSafe(plan, subscription) : 0,
          billingNote: plan.billing_note || "",
        }
      : null,
    status: subscription.status,
    active: paid,
    periodStart: subscription.period_start_at || subscription.started_at,
    renewalDate: subscription.current_period_end,
    cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
    autoRenew: Boolean(subscription.auto_renew),
    renewalMethodSaved: Boolean(subscription.renewal_authorization),
    renewalLastError: subscription.renewal_last_error || "",
    credits,
    agents: {
      used: Number(counts.assistants || 0),
      limit: paid ? assistantLimitForSafe(plan, subscription) : 0,
    },
    /* Informational only — never an allowance or a gate. */
    visitorsServed: Number(counts.customers || 0),
    conversations: Number(counts.conversations || 0),
    leads: Number(counts.leads || 0),
    warnings: THRESHOLDS.filter((threshold) => creditsPercent >= threshold).map(warningMeta),
  };
}

/* Local copy to avoid a circular import through plans.js at module load. It
   follows the same rule as plans.assistantLimitFor, including the AI agent
   allowance agreed on an active one-off custom engagement. */
function assistantLimitForSafe(plan, subscription) {
  /* Only a one-off engagement adds seats; a monthly/annual custom offer's
     number is already the plan's own allowance and must not be counted twice. */
  const terms = subscription?.custom_offer_terms || {};
  const agreed =
    terms.billingPeriod === "one-off" && !terms.carriedByPlan
      ? Math.max(0, Number(terms.assistantLimit || 0))
      : 0;
  if (!plan) return agreed;
  if (plan.custom) {
    const own = Math.max(0, Number(plan.assistant_limit || 0));
    if (own > 0) return own + agreed;
    const assigned = subscription?.agent_allowance;
    return (assigned == null ? 0 : Math.max(0, Number(assigned))) + agreed;
  }
  return Math.max(0, Number(plan.assistant_limit || 0)) + agreed;
}

/* Administrators hear about every usage threshold exactly once per account,
   billing period and threshold. */
async function notifyAdministrators({ meta, data, label }) {
  try {
    const admins = await query("select id from users where role = 'admin'");
    for (const admin of admins) {
      await createNotification({
        userId: admin.id,
        kind: "usage_warning",
        level: meta.level,
        title: `Customer credits: ${meta.title}`,
        body: `${data.plan?.name || "A customer"} account has used ${label}% of its SBD AI credits.`,
        link: "/admin?tab=revenue",
        dedupeKey: `usage-admin:${data.userId}:${meta.threshold}:${periodKey(data.periodStart)}:${admin.id}`,
        emailSubject: `Customer at ${meta.threshold}% of SBD AI credits`,
        emailText: [
          `A customer account has reached ${meta.threshold}% of its SBD AI credit allowance.`,
          `Credits used: ${Number(data.credits.used).toLocaleString("en-GB")} of ${Number(
            data.credits.allowance
          ).toLocaleString("en-GB")}.`,
          "Open the administrator revenue view for the full record.",
        ].join("\n"),
        pushBody: `A customer has used ${meta.threshold}% of their SBD AI credits.`,
        tag: `sbd-usage-admin-${meta.threshold}`,
      });
    }
  } catch (error) {
    console.error(`[usage] administrator warning failed: ${error.message}`);
  }
}

/**
 * Create the in-app/email/push warning rows for every threshold this account
 * has crossed in the current billing period. Idempotent: the dedupe key
 * contains the period start, so each warning is announced once per period —
 * for the customer and for the administrators.
 */
export async function syncUsageWarnings(userId, overview = null) {
  const data = overview || (await usageOverview(userId));
  data.userId = userId;
  const period = periodKey(data.periodStart);
  if (data.credits.unlimited) return [];

  const created = [];
  for (const threshold of THRESHOLDS) {
    if (data.credits.percent < threshold) continue;
    const meta = warningMeta(threshold);
    const result = await createNotification({
      userId,
      kind: "usage_warning",
      level: meta.level,
      title: meta.title,
      body: meta.body,
      link: `/dashboard?tab=usage&warning=credits-${threshold}`,
      dedupeKey: `usage:credits:${threshold}:${period}`,
      emailSubject: `${meta.title} — ${data.plan?.name || "your"} plan`,
      emailText: [
        meta.body,
        `AI credits: ${Number(data.credits.used).toLocaleString("en-GB")} of ${Number(
          data.credits.allowance
        ).toLocaleString("en-GB")} used (${data.credits.percent}%).`,
        `Monthly credits remaining: ${Number(data.credits.monthlyRemaining || 0).toLocaleString("en-GB")}.`,
        `Purchased credits remaining: ${Number(data.credits.purchasedRemaining || 0).toLocaleString("en-GB")}.`,
        data.renewalDate
          ? `Your current period renews on ${new Date(data.renewalDate).toLocaleDateString("en-GB", {
              day: "2-digit",
              month: "short",
              year: "numeric",
            })}.`
          : "",
        "You can renew, upgrade your plan or purchase additional credits in the dashboard.",
      ]
        .filter(Boolean)
        .join("\n"),
      pushBody: `You have used ${data.credits.percent}% of your SBD AI credits.`,
      tag: `sbd-usage-credits-${threshold}-${period}`,
    });
    if (result.inserted) created.push(meta);
    await notifyAdministrators({ meta, data, label: data.credits.percent });
  }

  return created;
}

/* Absolute dashboard URL for notification links (also used by email/push). */
export const dashboardLink = (path) => `${env.appUrl}${path.startsWith("/") ? path : `/${path}`}`;
