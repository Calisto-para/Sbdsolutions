import { query, one } from "./db.js";
import { env } from "./env.js";
import { sendNotificationEmail } from "./mail.js";
import { sendPush } from "./push.js";
import { publishUser } from "./realtime.js";

/* One place that records an in-app notification and, when the owner allows it,
   sends the same event by email and phone push.
 *
 * Deduplication is enforced by the database: notifications has a unique
 * (user_id, dedupe_key) index, so a retried request or a re-render of the
 * dashboard can never announce the same thing twice.
 */

export const NOTIFICATION_DEFAULTS = {
  push: true,
  email: true,
  humanRequests: true,
  newMessages: true,
  unanswered: true,
  usageWarnings: true,
};

/* Operator alerts have their own settings, one per admin account. Every alert
   type and every channel starts on, so a new operator is never quiet by
   accident. These settings only control operator alerts: customer
   notifications keep using NOTIFICATION_DEFAULTS above. */
export const ADMIN_ALERT_TYPES = {
  payment_received: "New payment received",
  payment_pending: "Payment waiting for manual verification",
  custom_request: "New custom plan or one-off request",
  support_request: "Customer asked for a human",
  plan_ending: "Plan or agreement about to end",
  plan_ended: "Plan or agreement ended, or an account was deactivated",
  sync_failed: "Website sync failed",
  signup: "New signup",
  review_submitted: "New customer review waiting for approval",
};

export const ADMIN_ALERT_CHANNELS = ["push", "inApp", "email"];

export const ADMIN_NOTIFICATION_DEFAULTS = Object.fromEntries(
  Object.keys(ADMIN_ALERT_TYPES).map((type) => [
    type,
    { push: true, inApp: true, email: true },
  ])
);

/* Merge what is stored on the account with the all-on defaults, so a missing
   key (or a row written before this feature existed) still receives alerts. */
export function adminNotificationSettings(user) {
  const stored = user?.preferences?.adminNotifications || {};
  const merged = {};
  for (const type of Object.keys(ADMIN_ALERT_TYPES)) {
    merged[type] = { ...ADMIN_NOTIFICATION_DEFAULTS[type] };
    for (const channel of ADMIN_ALERT_CHANNELS) {
      if (typeof stored?.[type]?.[channel] === "boolean") {
        merged[type][channel] = stored[type][channel];
      }
    }
  }
  return merged;
}

export async function saveAdminNotificationSettings(userId, patch) {
  const user = await one("select preferences from users where id = $1", [userId]);
  const current = user?.preferences || {};
  const adminNotifications = adminNotificationSettings(user);
  for (const type of Object.keys(ADMIN_ALERT_TYPES)) {
    for (const channel of ADMIN_ALERT_CHANNELS) {
      const value = patch?.[type]?.[channel];
      if (typeof value === "boolean") adminNotifications[type][channel] = value;
    }
  }
  const next = { ...current, adminNotifications };
  await query("update users set preferences = $2, updated_at = now() where id = $1", [
    userId,
    JSON.stringify(next),
  ]);
  return adminNotifications;
}

/* Older admin sends name only a kind. Map it to the alert type the operator
   can control. */
export function adminAlertTypeForKind(kind) {
  if (kind === "payment") return "payment_received";
  if (kind === "custom_request" || kind === "project_enquiry") return "custom_request";
  if (kind === "support_ticket") return "support_request";
  if (kind === "plan_expiry") return "plan_ended";
  if (kind === "sync_failed") return "sync_failed";
  if (kind === "signup") return "signup";
  return "";
}

export function notificationPreferences(user) {
  const stored = user?.preferences?.notifications || {};
  const merged = { ...NOTIFICATION_DEFAULTS };
  for (const key of Object.keys(NOTIFICATION_DEFAULTS)) {
    if (typeof stored[key] === "boolean") merged[key] = stored[key];
  }
  return merged;
}

export async function saveNotificationPreferences(userId, patch) {
  const user = await one("select preferences from users where id = $1", [userId]);
  const current = user?.preferences || {};
  const notifications = { ...notificationPreferences(user) };
  for (const key of Object.keys(NOTIFICATION_DEFAULTS)) {
    if (typeof patch?.[key] === "boolean") notifications[key] = patch[key];
  }
  const next = { ...current, notifications };
  await query("update users set preferences = $2, updated_at = now() where id = $1", [
    userId,
    JSON.stringify(next),
  ]);
  return notifications;
}

/* Which preference gates a given notification kind. Usage warnings and support
   requests are independent switches so a busy owner can mute one without
   losing the other. */
function allowed(prefs, kind) {
  if (kind === "usage_warning") return prefs.usageWarnings;
  if (["human_request", "human_missed", "human_contact", "unanswered"].includes(kind)) {
    return prefs.humanRequests;
  }
  if (kind === "visitor_message") return prefs.newMessages;
  return true;
}

async function ownerEmail(userId) {
  const row = await one(
    `select u.email, u.full_name, b.support_email, b.name as business_name
       from users u
       left join businesses b on b.user_id = u.id
      where u.id = $1`,
    [userId]
  );
  return {
    to: String(row?.support_email || row?.email || "").trim(),
    name: row?.business_name || row?.full_name || "",
  };
}

/**
 * Record and deliver a notification.
 *
 * email/push default to the owner's preferences; pass `forcePush` for events
 * that must always attempt a phone notification (still gated by the master
 * push switch). The returned `inserted` is false for a duplicate.
 */
export async function createNotification({
  userId,
  kind = "system",
  level = "info",
  title,
  body = "",
  link = "",
  conversationId = null,
  dedupeKey,
  emailSubject = "",
  emailText = "",
  pushBody = "",
  tag = "",
  /* Explicit recipient for messages that belong to the account's own address
     rather than the business support inbox (payment confirmations). */
  emailTo = "",
  /* A route that already sent its own, richer email sets this to false so the
     operator does not receive the same event twice. */
  sendEmail = true,
  allowPush = true,
  /* Operator alerts are governed by the admin's own alert settings, not by the
     customer notification switches on the same account. */
  useOwnerPreferences = true,
  forcePush = false,
  requireInteraction = false,
  /* These are user-visible alerts: high priority keeps Android from batching
     them into a delayed low-priority window while the app is backgrounded. */
  priority = "high",
}) {
  const key = String(dedupeKey || "").trim();
  if (!userId || !title || !key) return { inserted: false, notification: null };

  const inserted = await one(
    `insert into notifications (user_id, kind, level, title, body, link, conversation_id, dedupe_key)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (user_id, dedupe_key) do nothing
     returning *`,
    [userId, kind, level, title, body, link, conversationId, key]
  );
  if (!inserted) return { inserted: false, notification: null };

  const user = await one("select * from users where id = $1", [userId]);
  const prefs = notificationPreferences(user);
  const notify = useOwnerPreferences ? allowed(prefs, kind) : true;
  /* Urgent support events try the phone even if the owner muted other kinds;
     the master push switch is still respected. sendPush lets an operator alert
     use the admin's own per-type setting instead. */
  const deliverPush = allowPush && (notify || forcePush);
  const emailAllowed = useOwnerPreferences ? notify && prefs.email : true;
  const pushAllowed = useOwnerPreferences ? prefs.push : true;

  let emailStatus = "skipped";
  let pushStatus = "skipped";

  /* Notification links are stored app-relative ("/dashboard?tab=live…") for the
     in-app centre. An email client needs an absolute URL, so the same link is
     resolved against APP_URL before it is put in a message. */
  const emailLink = link
    ? /^https?:\/\//i.test(link)
      ? link
      : `${String(env.appUrl || "").replace(/\/$/, "")}${link}`
    : "";

  if (emailAllowed && sendEmail) {
    try {
      /* Payment confirmations must reach the paying customer's registered
         address. The support inbox is a different, business-level address and
         is never substituted for it. */
      const to = emailTo
        ? String(emailTo).trim()
        : (await ownerEmail(userId)).to;
      emailStatus = to ? "sending" : "no-address";
      if (to) {
        const result = await sendNotificationEmail(
          {
            title,
            text: emailText || body,
            link: emailLink,
            businessName: user?.business_name || "",
          },
          to
        );
        emailStatus = result?.delivered ? "sent" : "failed";
      }
    } catch (error) {
      emailStatus = "failed";
      console.error(`[notify] email failed for ${userId}: ${error.message}`);
    }
  }

  if (deliverPush && pushAllowed) {
    pushStatus = "sending";
    try {
      const devices = await query("select id, token from push_devices where user_id = $1", [userId]);
      if (!devices.length) {
        pushStatus = "no-devices";
        await recordPushEvent({
          userId,
          notificationId: inserted.id,
          conversationId,
          kind,
          status: "no-devices",
          devices: 0,
        });
      } else {
        const absolutePushLink = emailLink || `${String(env.appUrl || "").replace(/\/$/, "")}/dashboard`;
        const result = await sendPush(
          devices.map((device) => device.token),
          {
            title,
            /* Never put visitor content on a lock screen. */
            body: pushBody || body,
            link: absolutePushLink,
            tag: tag || `sbd-${kind}`,
            kind,
            conversationId: conversationId || "",
            requireInteraction,
            priority,
            /* The in-app link stays app-relative; the worker resolves it. */
            data: {
              kind,
              conversationId: conversationId || "",
              link: link || "/dashboard",
            },
          }
        );
        if (result.invalid?.length) {
          await query(
            "delete from push_devices where user_id = $1 and token = any($2::text[])",
            [userId, result.invalid]
          );
        }
        pushStatus = result.sent ? "sent" : result.failed ? "failed" : "no-devices";
        if (result.sent && result.failed) pushStatus = "partial";
        const gone = await query(
          "select id, token from push_devices where user_id = $1 and token = any($2::text[])",
          [userId, result.failedTokens?.length ? result.failedTokens : [""] ]
        );
        if (gone.length && result.detail) {
          await query("update push_devices set last_error = $1 where id = any($2::uuid[])", [
            String(result.detail).slice(0, 300),
            gone.map((device) => device.id),
          ]);
        }
        /* queued -> accepted by FCM (message id returned) -> failed. FCM
           accepting a message is not proof it was shown on the phone, so the
           event records exactly what the server knows. */
        await recordPushEvent({
          userId,
          notificationId: inserted.id,
          conversationId,
          kind,
          status: result.sent ? "accepted" : "failed",
          devices: devices.length,
          accepted: result.sent || 0,
          failed: result.failed || 0,
          invalid: result.invalid?.length || 0,
          fcmMessageId: result.messageIds?.[0] || "",
          detail: result.detail || "",
        });
      }
    } catch (error) {
      pushStatus = "failed";
      console.error(`[notify] push failed for ${userId}: ${error.message}`);
      await recordPushEvent({
        userId,
        notificationId: inserted.id,
        conversationId,
        kind,
        status: "failed",
        detail: String(error.message || "send failed").slice(0, 300),
      }).catch(() => {});
    }
  } else if (deliverPush && !pushAllowed) {
    pushStatus = "skipped";
  }

  const row = await one(
    `update notifications set email_status = $2, push_status = $3 where id = $1 returning *`,
    [inserted.id, emailStatus, pushStatus]
  );

  /* Realtime notification events go to the addressed account's own channel,
     never to a business-wide stream shared with support staff. */
  publishUser(userId, "notification", {
    notification: shape(row),
    unread: await unreadCount(userId, await notificationScope(user)),
  });

  return { inserted: true, notification: shape(row), emailStatus, pushStatus };
}

/* One shared path for every operator alert: a real payment (webhook or the
   admin Verify button), a custom plan request, a support ticket or a project
   enquiry. It writes the in-app row for every admin account and sends the
   email to that admin address. The event key is claimed in the database first,
   so a replay or a second click alerts nobody twice.

   Every failure is caught here. A notification problem must never fail a
   payment or a customer's request. */
export async function notifyAdministrators({
  key,
  kind = "admin",
  alertType = "",
  level = "info",
  title,
  body = "",
  link = "/admin",
  emailSubject = "",
  emailText = "",
  pushBody = "",
  tag = "",
  email = true,
}) {
  const eventKey = String(key || "").trim();
  if (!eventKey || !title) return { alerts: 0, duplicate: false };
  try {
    const claimed = await one(
      `insert into notification_events (key) values ($1)
       on conflict (key) do nothing returning key`,
      [eventKey]
    );
    if (!claimed) return { alerts: 0, duplicate: true };
  } catch (error) {
    console.error(`[notify] could not claim admin event ${eventKey}: ${error.message}`);
    return { alerts: 0, duplicate: false };
  }

  let alerts = 0;
  const emailed = new Set();
  const type = alertType || adminAlertTypeForKind(kind);
  /* If every admin has this type's email off, the direct ADMIN_EMAIL fallback
     stays quiet too. With no admin account yet the fallback still works, so a
     fresh install never loses its first alert. */
  let anyEmail = true;
  try {
    const admins = await query(
      "select id, email, preferences from users where role = 'admin'"
    );
    anyEmail = admins.length === 0;
    for (const admin of admins) {
      const channels = type
        ? adminNotificationSettings(admin)[type]
        : { push: true, inApp: true, email: true };
      if (channels.email) anyEmail = true;
      const address = String(admin.email || "").trim().toLowerCase();
      if (address) emailed.add(address);
      const result = await createNotification({
        userId: admin.id,
        kind,
        level,
        title,
        body,
        link,
        dedupeKey: `admin-event:${eventKey}`,
        emailTo: address,
        sendEmail: email && channels.email,
        allowPush: channels.push,
        useOwnerPreferences: false,
        emailSubject: emailSubject || title,
        emailText: emailText || body,
        pushBody,
        tag: tag || `sbd-admin-${eventKey}`,
      }).catch((error) => {
        console.error(`[notify] admin notification failed for ${admin.id}: ${error.message}`);
        return { inserted: false };
      });
      if (result?.inserted) alerts += 1;
    }
  } catch (error) {
    console.error(`[notify] admin notification list failed: ${error.message}`);
  }

  /* ADMIN_EMAIL can be set before the operator account exists. Email those
     addresses directly so an alert is never lost while the account is being
     created. */
  if (email && anyEmail) {
    const absoluteLink = /^https?:\/\//i.test(link)
      ? link
      : `${String(env.appUrl || "").replace(/\/$/, "")}${link}`;
    for (const address of env.adminEmails) {
      if (emailed.has(address)) continue;
      try {
        await sendNotificationEmail(
          { title, text: emailText || body, link: absoluteLink },
          address
        );
      } catch (error) {
        console.error(`[notify] admin email failed: ${error.message}`);
      }
    }
  }

  return { alerts, duplicate: false };
}

/* Server-side trail for every push attempt, used by the diagnostics view. A
   logging failure must never break the notification itself. */
async function recordPushEvent(event) {
  try {
    await query(
      `insert into push_events
         (user_id, notification_id, conversation_id, kind, status, devices,
          accepted, failed, invalid, fcm_message_id, detail)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        event.userId,
        event.notificationId || null,
        event.conversationId || null,
        String(event.kind || "").slice(0, 60),
        event.status || "queued",
        event.devices || 0,
        event.accepted || 0,
        event.failed || 0,
        event.invalid || 0,
        String(event.fcmMessageId || "").slice(0, 300),
        String(event.detail || "").slice(0, 500),
      ]
    );
  } catch (error) {
    console.error(`[notify] push event log failed: ${error.message}`);
  }
}

export const shape = (row) =>
  row
    ? {
        id: row.id,
        kind: row.kind,
        level: row.level,
        title: row.title,
        body: row.body,
        link: row.link || "",
        conversationId: row.conversation_id || null,
        read: Boolean(row.read_at),
        readAt: row.read_at,
        emailStatus: row.email_status || "",
        pushStatus: row.push_status || "",
        createdAt: row.created_at,
      }
    : null;

/* Which notifications a signed-in account may read.
 *
 * Owners and operators see their own rows only. A support representative sees
 * notifications addressed to their own account that belong to the business
 * they currently work for: nothing from another business, and nothing at all
 * once the seat is inactive. The scope is always derived from the session, so
 * a request id, email or owner id in the query string can never widen it. */
export async function notificationScope(user) {
  const userId = user?.id;
  if (!userId) return { userId: "", ownerId: "" };
  if (user.role !== "staff") return { userId, ownerId: "" };

  const seat = await one(
    "select owner_id, status from staff_members where user_id = $1 limit 1",
    [userId]
  );
  if (!seat || seat.status !== "active") {
    return { error: "Your support seat is not active. Ask the business owner to re-enable it.", code: "STAFF_INACTIVE" };
  }
  return { userId, ownerId: seat.owner_id };
}

/* SQL predicate (and its parameters) for one scope. Kept in one place so the
   list, the badge count and mark-as-read can never disagree. */
export function notificationFilter(scope, startIndex) {
  if (!scope?.ownerId) return { sql: "", params: [] };
  const index = Number(startIndex || 2);
  return {
    sql: ` and (notifications.conversation_id is null or notifications.conversation_id in (
             select id from conversations where user_id = $${index}))`,
    params: [scope.ownerId],
  };
}

export async function unreadCount(userId, scope = null) {
  const filter = notificationFilter({ ownerId: scope?.ownerId || "" }, 2);
  const row = await one(
    `select count(*)::int as count from notifications
      where notifications.user_id = $1 and notifications.read_at is null${filter.sql}`,
    [userId, ...filter.params]
  );
  return Number(row?.count || 0);
}
