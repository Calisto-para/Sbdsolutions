import { one, query } from "./db.js";
import { subscriptionEntitlement } from "./plans.js";
import { SERVICE_WHATSAPP_AI } from "./cancellation.js";

/* The provider-free half of the WhatsApp product.

   Nothing in this file calls Gupshup, Meta or any other provider. It owns the
   channel record, the plan limits, the counters and the one shared answer to
   "may this account send one more AI reply now?". The provider part will call
   maySendWhatsappReply() before it sends anything. */

export const WHATSAPP_CHANNEL = "whatsapp";

export const WHATSAPP_MESSAGES = {
  NOT_ENABLED: "WhatsApp is not switched on for this account.",
  STOPPED: "The WhatsApp channel is stopped. An operator can switch it back on.",
  DEACTIVATED:
    "The account has been deactivated by the operator. All paid services, including WhatsApp, are stopped.",
  NOT_PAID:
    "There is no active paid plan for this account. A verified payment must open the plan before WhatsApp can reply.",
  REPLY_LIMIT:
    "The monthly WhatsApp AI reply limit for this plan is used up. Reset the counter or upgrade the plan to continue.",
  CUSTOMER_LIMIT:
    "The monthly WhatsApp customer limit for this plan is reached. New customers are paused until the next period.",
};

const fixedNumber = (value) => {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

export function whatsappPlanLimits(plan) {
  if (!plan) return { replyLimit: 0, customerLimit: 0 };
  /* Enterprise is an agreement: no fixed cap. */
  if (plan.custom) return { replyLimit: null, customerLimit: null };
  return {
    replyLimit: fixedNumber(plan.reply_limit),
    customerLimit: fixedNumber(plan.customer_limit),
  };
}

export function whatsappPlanView(plan) {
  if (!plan) return null;
  const limits = whatsappPlanLimits(plan);
  return {
    id: plan.id,
    name: plan.name,
    price: Number(plan.price),
    currency: plan.currency,
    custom: Boolean(plan.custom),
    billingNote: plan.billing_note || "",
    replyLimit: limits.replyLimit,
    customerLimit: limits.customerLimit,
    features: Array.isArray(plan.features) ? plan.features : [],
  };
}

export async function listWhatsappPlans() {
  return query(
    "select * from plans where channel_type = $1 order by sort_order asc",
    [WHATSAPP_CHANNEL]
  );
}

export async function whatsappChannel(userId) {
  if (!userId) return null;
  return one("select * from whatsapp_channels where user_id = $1", [userId]);
}

export async function whatsappChannelWithPlan(userId) {
  if (!userId) return null;
  return one(
    `select c.*, p.name as plan_name, p.price as plan_price, p.currency as plan_currency,
            p.custom as plan_custom, p.billing_note as plan_billing_note,
            p.reply_limit as plan_reply_limit, p.customer_limit as plan_customer_limit
       from whatsapp_channels c
       join plans p on p.id = c.plan_id
      where c.user_id = $1`,
    [userId]
  );
}

/* The one shared check. It follows the same rules as the rest of the product:
   a plan that is active and paid, an account that is not deactivated or
   expired, replies below the plan limit, and customers below the plan limit.
   It returns a clear reason whenever it says no. */
export async function maySendWhatsappReply(userId) {
  const row = await whatsappChannelWithPlan(userId);
  if (!row) {
    return { allowed: false, code: "WHATSAPP_NOT_ENABLED", reason: WHATSAPP_MESSAGES.NOT_ENABLED };
  }
  const plan = {
    id: row.plan_id,
    name: row.plan_name,
    custom: row.plan_custom,
    reply_limit: row.plan_reply_limit,
    customer_limit: row.plan_customer_limit,
  };
  const limits = whatsappPlanLimits(plan);

  if (row.status !== "active") {
    return {
      allowed: false,
      code: "WHATSAPP_STOPPED",
      reason: row.stopped_reason || WHATSAPP_MESSAGES.STOPPED,
    };
  }

  /* The same subscription rule every other paid service uses: a paid period
     that is still open, a verified payment (ai_enabled), and no cancelled
     service. An operator deactivation is a full stop. */
  const account = await one("select suspended_at from users where id = $1", [userId]);
  const subscription = await one("select status from subscriptions where user_id = $1", [userId]);
  if (account?.suspended_at || subscription?.status === "deactivated") {
    return { allowed: false, code: "ACCOUNT_DEACTIVATED", reason: WHATSAPP_MESSAGES.DEACTIVATED };
  }
  const entitlement = await subscriptionEntitlement(userId, SERVICE_WHATSAPP_AI);
  if (!entitlement.ok) {
    return { allowed: false, code: entitlement.code || "SUBSCRIPTION_INACTIVE", reason: WHATSAPP_MESSAGES.NOT_PAID };
  }

  const repliesUsed = Number(row.replies_used || 0);
  if (limits.replyLimit != null && repliesUsed >= limits.replyLimit) {
    return { allowed: false, code: "REPLY_LIMIT_REACHED", reason: WHATSAPP_MESSAGES.REPLY_LIMIT };
  }

  const customersUsed = Number(row.customers_used || 0);
  if (limits.customerLimit != null && customersUsed >= limits.customerLimit) {
    return { allowed: false, code: "CUSTOMER_LIMIT_REACHED", reason: WHATSAPP_MESSAGES.CUSTOMER_LIMIT };
  }

  return { allowed: true, code: "OK", reason: "" };
}

/* A read-only view for the account owner: channel, plan, replies used and
   replies left. It never offers a setting that looks like a provider
   connection, because no provider exists yet. */
export async function whatsappSummary(userId) {
  const row = await whatsappChannelWithPlan(userId);
  if (!row) return { enabled: false, channel: null };
  const plan = {
    id: row.plan_id,
    name: row.plan_name,
    price: row.plan_price,
    currency: row.plan_currency,
    custom: row.plan_custom,
    billing_note: row.plan_billing_note,
    reply_limit: row.plan_reply_limit,
    customer_limit: row.plan_customer_limit,
    features: [],
  };
  const limits = whatsappPlanLimits(plan);
  const repliesUsed = Number(row.replies_used || 0);
  const customersUsed = Number(row.customers_used || 0);
  const decision = await maySendWhatsappReply(userId);
  return {
    enabled: true,
    channel: {
      status: row.status,
      connected: row.status === "active",
      businessNumber: row.business_number,
      stoppedReason: row.stopped_reason || "",
      periodStartedAt: row.period_started_at,
    },
    plan: whatsappPlanView(plan),
    repliesUsed,
    repliesLeft: limits.replyLimit == null ? null : Math.max(0, limits.replyLimit - repliesUsed),
    customersUsed,
    customersLeft:
      limits.customerLimit == null ? null : Math.max(0, limits.customerLimit - customersUsed),
    canReply: decision.allowed,
    reason: decision.reason,
    code: decision.code,
  };
}

/* Shared stop. Every path that ends access (plan end, expiry, deactivation)
   calls this one function, so one fix stops WhatsApp everywhere. A channel that
   was on is marked for restore; one the operator stopped by hand is not. */
export async function stopWhatsappChannel(userId, reason = "") {
  if (!userId) return 0;
  await query(
    `update whatsapp_channels
        set restore_on_reactivate = (status = 'active'),
            status = 'stopped',
            stopped_reason = $2,
            updated_at = now()
      where user_id = $1`,
    [userId, reason]
  );
  return 1;
}

/* Shared restore, used only by a full reactivation. It brings back a channel
   that an automatic stop took down, never one the operator stopped. */
export async function restoreWhatsappChannel(userId) {
  if (!userId) return 0;
  await query(
    `update whatsapp_channels
        set status = 'active',
            stopped_reason = '',
            restore_on_reactivate = false,
            updated_at = now()
      where user_id = $1 and restore_on_reactivate = true`,
    [userId]
  );
  return 1;
}

/* Stop the channel only when the account has no paid access left. Ending one
   agreement must not stop a channel while another agreement still pays. */
export async function stopWhatsappIfUnpaid(userId, reason = "") {
  if (!userId) return false;
  const entitlement = await subscriptionEntitlement(userId, SERVICE_WHATSAPP_AI);
  if (entitlement.ok) return false;
  await stopWhatsappChannel(userId, reason);
  return true;
}
