import { query, one } from "./db.js";
import { createNotification } from "./notify.js";

/*
 * Cancellation and reactivation for SBD AI services.
 *
 * When a customer cancels a subscription:
 * - The subscription is marked canceled (cancel_at_period_end = true, status = 'canceled')
 * - The specific AI service (website_ai or whatsapp_ai) is added to blocked_services
 * - The customer's account, configuration, conversations, knowledge, billing records are preserved
 * - The service is blocked from processing new AI requests
 *
 * When a customer reactivates:
 * - The blocked service is removed from blocked_services
 * - Access is restored to the existing configuration and conversation history
 * - No credits are duplicated, no configurations are recreated
 */

export const SERVICE_WEBSITE_AI = "website_ai";
export const SERVICE_WHATSAPP_AI = "whatsapp_ai";

/* Block a specific AI service for this subscription.
   Called when the customer cancels that service. */
export async function blockService(userId, service) {
  if (![SERVICE_WEBSITE_AI, SERVICE_WHATSAPP_AI].includes(service)) {
    throw new Error(`Unknown service: ${service}`);
  }
  const current = await one(
    `select blocked_services from subscriptions where user_id = $1`,
    [userId]
  );
  const blocked = current?.blocked_services || [];
  const blockedArr = Array.isArray(blocked) ? blocked : [];
  if (!blockedArr.includes(service)) {
    blockedArr.push(service);
    await query(
      `update subscriptions set blocked_services = $2, updated_at = now() where user_id = $1`,
      [userId, JSON.stringify(blockedArr)]
    );
  }
}

/* Unblock a specific AI service for this subscription.
   Called when the customer reactivates that service. */
export async function unblockService(userId, service) {
  if (![SERVICE_WEBSITE_AI, SERVICE_WHATSAPP_AI].includes(service)) {
    throw new Error(`Unknown service: ${service}`);
  }
  const current = await one(
    `select blocked_services from subscriptions where user_id = $1`,
    [userId]
  );
  const blocked = current?.blocked_services || [];
  const blockedArr = Array.isArray(blocked) ? blocked : [];
  const index = blockedArr.indexOf(service);
  if (index !== -1) {
    blockedArr.splice(index, 1);
    await query(
      `update subscriptions set blocked_services = $2, updated_at = now() where user_id = $1`,
      [userId, JSON.stringify(blockedArr)]
    );
  }
}

/* Check whether a specific AI service is blocked for this account.
   Returns true if the service is blocked (customer canceled it). */
export async function isServiceBlocked(userId, service) {
  if (![SERVICE_WEBSITE_AI, SERVICE_WHATSAPP_AI].includes(service)) {
    return false;
  }
  const sub = await one(
    `select blocked_services from subscriptions where user_id = $1`,
    [userId]
  );
  const blocked = sub?.blocked_services || [];
  const blockedArr = Array.isArray(blocked) ? blocked : [];
  return blockedArr.includes(service);
}

/* Get the list of blocked services for an account. */
export async function blockedServices(userId) {
  const sub = await one(
    `select blocked_services from subscriptions where user_id = $1`,
    [userId]
  );
  const blocked = sub?.blocked_services || [];
  return Array.isArray(blocked) ? blocked : [];
}

/* Schedule cancellation for the end of the paid period.
   The subscription is flagged so no renewal is charged, but the AI service is
   NOT blocked: the customer keeps the access they already paid for until
   current_period_end passes. At that point the shared entitlement check makes
   the service unavailable automatically. All customer data is preserved. */
export async function cancelService(userId, service, { notify = true } = {}) {
  if (![SERVICE_WEBSITE_AI, SERVICE_WHATSAPP_AI].includes(service)) {
    throw new Error(`Unknown service: ${service}`);
  }
  const serviceName =
    service === SERVICE_WEBSITE_AI ? "Website AI Assistant" :
    service === SERVICE_WHATSAPP_AI ? "WhatsApp AI Automation" :
    service;

  await query(
    `update subscriptions
        set cancel_at_period_end = true, status = 'canceled', updated_at = now()
      where user_id = $1`,
    [userId]
  );

  if (notify) {
    await createNotification({
      userId,
      kind: "subscription",
      level: "warning",
      title: `${serviceName} cancellation scheduled`,
      body: `Your ${serviceName} subscription is cancelled at the end of your paid period. It stays available until then, and no further renewal will be charged. Your account, configuration, conversations and billing records are preserved.`,
      link: "/dashboard?tab=subscriptions",
      dedupeKey: `service-canceled:${service}:${userId}`,
      emailSubject: `${serviceName} cancellation scheduled`,
      emailText: [
        `Your ${serviceName} subscription is cancelled at the end of the current paid period.`,
        "You keep access until that date and no further renewal will be charged.",
        "Your account, AI configuration, conversations, knowledge base and billing records are all preserved.",
        "You can reactivate from your dashboard at any time.",
      ].join("\n"),
      pushBody: `${serviceName} cancellation scheduled. Access continues until the paid period ends.`,
      tag: `sbd-canceled-${service}-${userId}`,
    }).catch(() => {});
  }

  return { userId, service, canceled: true, scheduled: true };
}

/* Cancel a specific AI service immediately.
   Blocks the service from processing new AI requests AND marks the subscription
   as canceled at period end so renewal is stopped. The service is blocked
   immediately - the widget shows "temporarily unavailable" right away.

   Preserves all customer data, configuration, conversations, knowledge and
   billing records. Only the AI processing is blocked. */
export async function cancelServiceImmediately(userId, service, { notify = true } = {}) {
  if (![SERVICE_WEBSITE_AI, SERVICE_WHATSAPP_AI].includes(service)) {
    throw new Error(`Unknown service: ${service}`);
  }

  const serviceName =
    service === SERVICE_WEBSITE_AI ? "Website AI Assistant" :
    service === SERVICE_WHATSAPP_AI ? "WhatsApp AI Automation" :
    service;

  /* Block the service immediately so AI requests are rejected. */
  await blockService(userId, service);

  /* Also mark the subscription as canceled at period end so renewal stops.
     The service is already blocked, so AI is unavailable immediately. */
  await query(
    `update subscriptions
        set cancel_at_period_end = true, status = 'canceled', updated_at = now()
      where user_id = $1`,
    [userId]
  );

  if (notify) {
    await createNotification({
      userId,
      kind: "subscription",
      level: "warning",
      title: `${serviceName} cancelled immediately`,
      body: `Your ${serviceName} subscription has been cancelled immediately. AI responses are no longer available. Your account, configuration, conversations and billing records are preserved. You can reactivate at any time from your dashboard.`,
      link: "/dashboard?tab=subscriptions",
      dedupeKey: `service-canceled-immediately:${service}:${userId}`,
      emailSubject: `${serviceName} cancelled immediately — reactivate anytime`,
      emailText: [
        `Your ${serviceName} subscription has been cancelled immediately.`,
        "AI responses are no longer available.",
        "Your account, AI configuration, conversations, knowledge base and billing records are all preserved.",
        "You can reactivate from your dashboard at any time.",
      ].join("\n"),
      pushBody: `${serviceName} cancelled immediately. You can reactivate from your dashboard.`,
      tag: `sbd-canceled-immediately-${service}-${userId}`,
    }).catch(() => {});
  }

  return { userId, service, canceled: true, immediate: true };
}

/* Reactivate a specific AI service for a customer.
   Restores access to the existing configuration and conversation history.
   Does not duplicate credits or create duplicate configurations. */
export async function reactivateService(userId, service, { notify = true } = {}) {
  const serviceName =
    service === SERVICE_WEBSITE_AI ? "Website AI Assistant" :
    service === SERVICE_WHATSAPP_AI ? "WhatsApp AI Automation" :
    service;

  const wasBlocked = await isServiceBlocked(userId, service);
  await unblockService(userId, service);

  if (notify) {
    await createNotification({
      userId,
      kind: "subscription",
      level: "success",
      title: `${serviceName} reactivated`,
      body: `Your ${serviceName} is active again. Your existing AI configuration, knowledge base and conversation history are preserved — nothing was recreated or duplicated.`,
      link: "/dashboard?tab=subscriptions",
      dedupeKey: `service-reactivated:${service}:${userId}`,
      emailSubject: `${serviceName} reactivated`,
      emailText: [
        `Your ${serviceName} is active again.`,
        "Your existing AI configuration, knowledge base and conversation history are preserved.",
        "Nothing was recreated or duplicated.",
      ].join("\n"),
      pushBody: `${serviceName} reactivated. Your existing setup is restored.`,
      tag: `sbd-reactivated-${service}-${userId}`,
    }).catch(() => {});
  }

  return { userId, service, reactivated: true, wasBlocked };
}

/* Check if a customer's subscription is canceled AND the specific service is blocked.
   This is the gate used before processing AI requests. */
export async function isAiServiceAvailable(userId, service) {
  if (!userId || !service) return false;

  /* First check: is the service blocked by cancellation? */
  if (await isServiceBlocked(userId, service)) {
    return false;
  }

  /* Second check: get the subscription status */
  const sub = await one(
    `select status, cancel_at_period_end, current_period_end, plan_id from subscriptions where user_id = $1`,
    [userId]
  );

  if (!sub) return false;

  /* If the subscription is canceled and the period has ended, service is unavailable */
  if (sub.status === "canceled" && sub.cancel_at_period_end) {
    const periodEnd = new Date(sub.current_period_end);
    const now = new Date();
    if (periodEnd <= now) {
      return false;
    }
  }

  /* If the service is blocked (canceled by customer), it's unavailable regardless of period */
  if (await isServiceBlocked(userId, service)) {
    return false;
  }

  return true;
}
