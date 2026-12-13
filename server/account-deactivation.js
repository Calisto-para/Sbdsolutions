import { one, query } from "./db.js";
import { createNotification } from "./notify.js";
import { restoreWhatsappChannel, stopWhatsappChannel } from "./whatsapp.js";

/* Operator deactivation is a full stop, not a cancellation.

   It uses the same access check as expiry: users.suspended_at makes
   accountHasPaidAccess() and subscriptionEntitlement() refuse every paid
   service. The subscription row is marked `deactivated` and keeps its plan,
   period and credit balances, so the record stays honest. No agreement is
   ended and no credit is withdrawn here: this is the operator's own act, not
   an expiry. */

export const DEACTIVATION_MESSAGE =
  "This account has been deactivated by the operator. AI replies, human support and all other paid services are stopped. The owner can reactivate it from the admin panel.";

const CONTACT =
  "If this is a mistake, contact SBD Solutions on WhatsApp (+234 906 392 4288) and ask the operator to reactivate the account.";

async function tellCustomer(user, reason) {
  try {
    const userRow = await one("select id, email, full_name from users where id = $1", [user]);
    if (!userRow?.email) return { sent: false };
    /* One claim per deactivation. A retried admin click cannot send twice. */
    const key = `account-deactivated:${user}:${new Date().toISOString()}`;
    const claimed = await one(
      "insert into notification_events (key) values ($1) on conflict (key) do nothing returning key",
      [key]
    );
    if (!claimed) return { sent: false, duplicate: true };
    const title = "Your account has been deactivated";
    const body =
      `Your SBD Solutions account has been deactivated by the operator. All paid services are stopped: the AI agent, the website widget, human support, seats, knowledge and website sync. ` +
      `Your plan, credits and data are kept for the record. ${CONTACT}` +
      (reason ? ` Reason recorded: ${reason}` : "");
    const result = await createNotification({
      userId: user,
      kind: "account",
      level: "critical",
      title,
      body,
      link: "/dashboard?tab=subscription",
      dedupeKey: key,
      emailTo: userRow.email,
      sendEmail: true,
      emailSubject: "Your SBD Solutions account has been deactivated",
      emailText: body,
      pushBody: title,
      tag: "sbd-account-deactivated",
    });
    return { sent: Boolean(result?.inserted) };
  } catch (error) {
    /* A notice failure must never stop the deactivation. */
    console.error(`[account] deactivation notice failed for ${user}: ${error.message}`);
    return { sent: false };
  }
}

export async function deactivateAccount(userId, { reason = "" } = {}) {
  if (!userId) return { ok: false, message: "Choose an account." };
  const user = await one("select id, email, suspended_at from users where id = $1", [userId]);
  if (!user) return { ok: false, message: "That account was not found." };
  const existing = await one("select * from subscriptions where user_id = $1", [userId]);
  const wasSuspended = Boolean(user.suspended_at);

  if (wasSuspended && existing?.status === "deactivated") {
    return { ok: true, already: true, message: "This account is already deactivated. Nothing changed." };
  }

  await query(
    `update users
        set suspended_at = now(),
            suspended_reason = $2,
            updated_at = now()
      where id = $1`,
    [userId, reason || "Deactivated by operator"]
  );
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
     values ($1, 'starter', 'deactivated', false, now())
     on conflict (user_id) do update
        set status = 'deactivated',
            ai_enabled = false,
            cancel_at_period_end = false,
            updated_at = now()`,
    [userId]
  );

  /* The shared stop reaches WhatsApp too, so one deactivation stops every
     paid service, not only the website side. */
  await stopWhatsappChannel(userId, "Account deactivated by the operator.");

  /* One notice per deactivation. A second stop, or a status change on an
     already suspended account, does not send it again. */
  const notice = wasSuspended ? { sent: false } : await tellCustomer(userId, reason);
  return {
    ok: true,
    already: false,
    noticeSent: notice.sent,
    message: "Account deactivated. All paid services are stopped; the plan, credits and data are kept.",
  };
}

export async function reactivateAccount(userId) {
  if (!userId) return { ok: false, message: "Choose an account." };
  const user = await one("select id, email, suspended_at from users where id = $1", [userId]);
  if (!user) return { ok: false, message: "That account was not found." };
  const existing = await one("select * from subscriptions where user_id = $1", [userId]);

  await query(
    `update users
        set suspended_at = null,
            suspended_reason = '',
            updated_at = now()
      where id = $1`,
    [userId]
  );

  if (existing) {
    /* A deactivated account comes back in one step. A paid period that is
       still open is kept; an account whose period passed while it was
       deactivated gets a fresh operator activation period, the same rule the
       admin Active action uses. */
    const periodOpen = existing.current_period_end && new Date(existing.current_period_end) > new Date();
    await query(
      `update subscriptions
          set status = 'active',
              ai_enabled = true,
              cancel_at_period_end = false,
              current_period_end = case when $2::boolean then current_period_end
                                        else now() + interval '30 days' end,
              updated_at = now()
        where user_id = $1`,
      [userId, Boolean(periodOpen)]
    );
  }
  /* A full reactivation restores a WhatsApp channel that an automatic stop
     took down. A channel the operator stopped by hand stays stopped. */
  await restoreWhatsappChannel(userId);

  return { ok: true, message: "Account reactivated. The plan, seats and services are back on." };
}
