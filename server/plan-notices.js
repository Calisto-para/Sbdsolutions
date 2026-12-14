import { query } from "./db.js";
import { createNotification, notifyAdministrators } from "./notify.js";

/* Customer and operator notices around a plan end.

   Three notices exist:
   - "Your plan ends on <date>" a few days before the end;
   - "Your plan has expired" at the end;
   - the same two events to the operators.

   Every notice is claimed by a stable key, so a minute sweep, a restart or two
   servers cannot send it twice. A failure is logged and swallowed: a mail or
   notification problem must never stop the expiry itself. */

const WARNING_DAYS = 3;
const RECENT_EXPIRY = "2";

const dateLabel = (value) =>
  new Date(value).toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });

const dateTimeLabel = (value) =>
  new Date(value).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

async function tellCustomer({ userId, email, title, body, link, dedupeKey, kind }) {
  try {
    return await createNotification({
      userId,
      kind: kind || "billing",
      level: "warning",
      title,
      body,
      link: link || "/dashboard?tab=subscription",
      dedupeKey,
      emailTo: email || "",
      sendEmail: true,
      emailSubject: title,
      emailText: body,
      pushBody: title,
      tag: `sbd-${dedupeKey}`,
    });
  } catch (error) {
    console.error(`[plan-notices] customer notice failed (${dedupeKey}): ${error.message}`);
    return { inserted: false };
  }
}

async function tellOperators({ key, alertType, title, body, link, emailSubject, emailText }) {
  try {
    return await notifyAdministrators({
      key,
      alertType: alertType || "plan_ended",
      kind: "plan_expiry",
      level: "warning",
      title,
      body,
      link: link || "/admin?tab=subscriptions",
      emailSubject,
      emailText,
      pushBody: title,
      tag: `sbd-${key}`,
    });
  } catch (error) {
    console.error(`[plan-notices] operator notice failed (${key}): ${error.message}`);
    return { alerts: 0 };
  }
}

/* Standard plans that are paid and will end inside the warning window. */
export async function notifyEndingPlans() {
  let sent = 0;
  try {
    const rows = await query(
      `select s.user_id, s.current_period_end, u.email,
              coalesce(p.name, 'your plan') as plan_name
         from subscriptions s
         join users u on u.id = s.user_id
         left join plans p on p.id = s.plan_id
        where s.status in ('active', 'canceled')
          and s.current_period_end is not null
          and s.current_period_end > now()
          and s.current_period_end <= now() + ($1::text || ' days')::interval
          and coalesce(p.custom, false) = false
          and coalesce(p.one_off_carrier, false) = false`,
      [WARNING_DAYS]
    );
    for (const row of rows) {
      const ends = new Date(row.current_period_end);
      const endKey = ends.toISOString();
      const title = `Your plan ends on ${dateLabel(ends)}`;
      const body =
        `Your ${row.plan_name} plan ends on ${dateTimeLabel(ends)}. ` +
        "When it ends, the AI agent, human support and the other paid services stop until you renew. " +
        "Your data and purchased credits are kept. Renew from Subscription to keep everything running.";
      const result = await tellCustomer({
        userId: row.user_id,
        email: row.email,
        title,
        body,
        dedupeKey: `plan-ending:${row.user_id}:${endKey}`,
      });
      if (result?.inserted) sent += 1;
      await tellOperators({
        key: `admin-plan-ending:${row.user_id}:${endKey}`,
        title: `Plan ends soon: ${row.email || row.user_id}`,
        body: `${row.email || row.user_id} — ${row.plan_name} ends on ${dateTimeLabel(ends)}.`,
        emailSubject: `Plan ends soon: ${row.email || row.user_id}`,
        emailText: `The plan for ${row.email || row.user_id} ends on ${dateTimeLabel(ends)}.`,
        alertType: "plan_ending",
        link: `/admin?tab=users&user=${row.user_id}`,
      });
    }
  } catch (error) {
    console.error(`[plan-notices] ending plan scan failed: ${error.message}`);
  }
  return sent;
}

/* Plans that have just ended. The window keeps an old account from receiving a
   fresh "expired" mail months later, while a restart still catches an expiry
   that happened during downtime. */
export async function notifyExpiredPlans() {
  let sent = 0;
  try {
    const rows = await query(
      `select s.user_id, s.current_period_end, u.email,
              coalesce(p.name, 'your plan') as plan_name
         from subscriptions s
         join users u on u.id = s.user_id
         left join plans p on p.id = s.plan_id
        where s.status = 'expired'
          and s.current_period_end is not null
          and s.current_period_end <= now()
          and s.current_period_end > now() - ($1::text || ' days')::interval
          and coalesce(p.custom, false) = false
          and coalesce(p.one_off_carrier, false) = false`,
      [RECENT_EXPIRY]
    );
    for (const row of rows) {
      const ends = new Date(row.current_period_end);
      const title = "Your plan has expired";
      const body =
        `Your ${row.plan_name} plan ended on ${dateTimeLabel(ends)}. ` +
        "The AI agent, human support and the other paid services are now paused. " +
        "Your account is back to the unpaid state: no plan, no AI agents and no seats. " +
        "Your data and purchased credits are kept. Renew or pay again to turn everything back on.";
      const result = await tellCustomer({
        userId: row.user_id,
        email: row.email,
        title,
        body,
        dedupeKey: `plan-expired:${row.user_id}:${ends.toISOString()}`,
      });
      if (result?.inserted) sent += 1;
      await tellOperators({
        key: `admin-plan-expired:${row.user_id}:${ends.toISOString()}`,
        title: `Account expired: ${row.email || row.user_id}`,
        body: `${row.email || row.user_id} — ${row.plan_name} expired on ${dateTimeLabel(ends)}. All paid services are locked.`,
        emailSubject: `Account expired: ${row.email || row.user_id}`,
        emailText: `The plan for ${row.email || row.user_id} expired on ${dateTimeLabel(ends)}. AI, support and seats are locked.`,
        alertType: "plan_ended",
        link: `/admin?tab=users&user=${row.user_id}`,
      });
    }
  } catch (error) {
    console.error(`[plan-notices] expired plan scan failed: ${error.message}`);
  }
  return sent;
}

/* Custom agreements: warn before the agreed end and tell the customer when the
   term closes the agreement. */
export async function notifyEndingAgreements() {
  let sent = 0;
  try {
    const rows = await query(
      `select o.id, o.name, r.user_id, u.email,
              coalesce(o.term_ends_at, o.activated_at + interval '30 days') as ends_at
         from custom_offers o
         join custom_requests r on r.id = o.request_id
         join users u on u.id = r.user_id
        where o.status = 'paid' and o.ended_at is null
          and coalesce(o.term_ends_at, o.activated_at + interval '30 days') > now()
          and coalesce(o.term_ends_at, o.activated_at + interval '30 days') <= now() + ($1::text || ' days')::interval`,
      [WARNING_DAYS]
    );
    for (const row of rows) {
      const ends = new Date(row.ends_at);
      const title = `Your agreement ends on ${dateLabel(ends)}`;
      const body =
        `Your custom agreement "${row.name}" ends on ${dateTimeLabel(ends)}. ` +
        "When it ends, its AI agents, seats, credits and human support stop until it is renewed or a new plan is active. " +
        "Your data and purchased credits are kept.";
      const result = await tellCustomer({
        userId: row.user_id,
        email: row.email,
        title,
        body,
        dedupeKey: `agreement-ending:${row.id}:${ends.toISOString()}`,
      });
      if (result?.inserted) sent += 1;
      await tellOperators({
        key: `admin-agreement-ending:${row.id}:${ends.toISOString()}`,
        title: `Agreement ends soon: ${row.email || row.user_id}`,
        body: `${row.email || row.user_id} — "${row.name}" ends on ${dateTimeLabel(ends)}.`,
        emailSubject: `Agreement ends soon: ${row.email || row.user_id}`,
        emailText: `The agreement "${row.name}" for ${row.email || row.user_id} ends on ${dateTimeLabel(ends)}.`,
        alertType: "plan_ending",
        link: `/admin?tab=users&user=${row.user_id}`,
      });
    }
  } catch (error) {
    console.error(`[plan-notices] ending agreement scan failed: ${error.message}`);
  }
  return sent;
}

export async function notifyExpiredAgreements() {
  let sent = 0;
  try {
    const rows = await query(
      `select o.id, o.name, o.ended_at, r.user_id, u.email
         from custom_offers o
         join custom_requests r on r.id = o.request_id
         join users u on u.id = r.user_id
        where o.status = 'paid' and o.ended_at is not null
          and o.ended_reason = 'term'
          and o.ended_at > now() - ($1::text || ' days')::interval`,
      [RECENT_EXPIRY]
    );
    for (const row of rows) {
      const title = "Your agreement has expired";
      const body =
        `Your custom agreement "${row.name}" reached its agreed end on ${dateTimeLabel(row.ended_at)}. ` +
        "Its AI agents, seats, unspent granted credits and human support are now stopped. " +
        "Your purchased credits and data are kept. Renew, pay again or ask us to activate an agreement to turn everything back on.";
      const result = await tellCustomer({
        userId: row.user_id,
        email: row.email,
        title,
        body,
        dedupeKey: `agreement-expired:${row.id}`,
      });
      if (result?.inserted) sent += 1;
      await tellOperators({
        key: `admin-agreement-expired:${row.id}`,
        title: `Agreement expired: ${row.email || row.user_id}`,
        body: `${row.email || row.user_id} — "${row.name}" reached its agreed end. All paid services for it are locked.`,
        emailSubject: `Agreement expired: ${row.email || row.user_id}`,
        emailText: `The agreement "${row.name}" for ${row.email || row.user_id} reached its agreed end.`,
        alertType: "plan_ended",
        link: `/admin?tab=users&user=${row.user_id}`,
      });
    }
  } catch (error) {
    console.error(`[plan-notices] expired agreement scan failed: ${error.message}`);
  }
  return sent;
}

export async function runPlanNotices() {
  const endingPlans = await notifyEndingPlans();
  const expiredPlans = await notifyExpiredPlans();
  const endingAgreements = await notifyEndingAgreements();
  const expiredAgreements = await notifyExpiredAgreements();
  return { endingPlans, expiredPlans, endingAgreements, expiredAgreements };
}
