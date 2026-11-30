import { one, query } from "./db.js";
import { createNotification } from "./notify.js";

/* Business-level human support configuration.
 *
 * Every value belongs to one account (`user_id` is the primary key), so one
 * business can never read or change another business's availability, wait time
 * or schedule. A missing row means the documented defaults: available, five
 * minutes, Monday to Friday 09:00–17:00 in UTC, no queue limit.
 */

export const AVAILABILITY = ["available", "temporarily_unavailable", "unavailable"];

export const DEFAULT_SUPPORT_SETTINGS = {
  availability: "available",
  expectedWaitMinutes: 5,
  /* Opening hours are opt-in. A business that never turned the weekly schedule
     on stays reachable whenever its manual switch says it is available, so the
     default hours can never silently hide the visitor countdown. */
  scheduleEnabled: false,
  scheduleOpen: "09:00",
  scheduleClose: "17:00",
  availableDays: [1, 2, 3, 4, 5],
  timezone: "UTC",
  maxWaiting: 0,
};

export const WAIT_PRESETS = [5, 10, 15, 20];
export const MAX_WAIT_MINUTES = 180;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const asTime = (value, fallback) => {
  const text = String(value || "").trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(text) ? text : fallback;
};

function asDays(value) {
  const source = Array.isArray(value)
    ? value
    : String(value || "")
        .split(",")
        .map((part) => part.trim());
  const days = [...new Set(source.map((part) => Number(part)).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort(
    (a, b) => a - b
  );
  return days.length ? days : [...DEFAULT_SUPPORT_SETTINGS.availableDays];
}

function asTimezone(value) {
  const text = String(value || "").trim();
  if (!text) return DEFAULT_SUPPORT_SETTINGS.timezone;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: text }).format(new Date());
    return text;
  } catch {
    return DEFAULT_SUPPORT_SETTINGS.timezone;
  }
}

export function shapeSettings(row) {
  /* Rows are snake_case; defaults are camelCase. They must be read separately:
     spreading the defaults over the row would hide the saved wait behind the
     default 5. */
  const saved = row || {};
  const scheduleEnabled = Boolean(saved.schedule_enabled);
  return {
    availability: AVAILABILITY.includes(saved.availability) ? saved.availability : "available",
    expectedWaitMinutes: clamp(Number(saved.expected_wait_minutes ?? 5) || 5, 1, MAX_WAIT_MINUTES),
    scheduleEnabled,
    scheduleOpen: asTime(saved.schedule_open, DEFAULT_SUPPORT_SETTINGS.scheduleOpen),
    scheduleClose: asTime(saved.schedule_close, DEFAULT_SUPPORT_SETTINGS.scheduleClose),
    availableDays: saved.available_days ? asDays(saved.available_days) : [...DEFAULT_SUPPORT_SETTINGS.availableDays],
    timezone: asTimezone(saved.timezone),
    maxWaiting: clamp(Number(saved.max_waiting ?? 0) || 0, 0, 500),
    /* The weekly schedule only applies when the business turned it on. Saving
       settings no longer switches it on behind their back. */
    scheduleEnforced: scheduleEnabled,
    updatedAt: saved.updated_at || null,
  };
}

export async function getSupportSettings(userId) {
  const row = await one("select * from support_settings where user_id = $1", [userId]);
  if (!row) return { ...DEFAULT_SUPPORT_SETTINGS, scheduleEnforced: false, updatedAt: null };
  return shapeSettings(row);
}

export async function saveSupportSettings(userId, patch = {}) {
  const current = await getSupportSettings(userId);
  const next = {
    availability:
      AVAILABILITY.includes(patch.availability) ? patch.availability : current.availability,
    scheduleEnabled:
      patch.scheduleEnabled === undefined ? Boolean(current.scheduleEnabled) : Boolean(patch.scheduleEnabled),
    expectedWaitMinutes:
      patch.expectedWaitMinutes === undefined
        ? current.expectedWaitMinutes
        : clamp(Math.round(Number(patch.expectedWaitMinutes) || current.expectedWaitMinutes), 1, MAX_WAIT_MINUTES),
    scheduleOpen: asTime(patch.scheduleOpen, current.scheduleOpen),
    scheduleClose: asTime(patch.scheduleClose, current.scheduleClose),
    availableDays: patch.availableDays === undefined ? current.availableDays : asDays(patch.availableDays),
    timezone: patch.timezone === undefined ? current.timezone : asTimezone(patch.timezone),
    maxWaiting:
      patch.maxWaiting === undefined
        ? current.maxWaiting
        : clamp(Math.round(Number(patch.maxWaiting) || 0), 0, 500),
  };
  const row = await one(
    `insert into support_settings
       (user_id, availability, expected_wait_minutes, schedule_enabled, schedule_open, schedule_close,
        available_days, timezone, max_waiting, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
     on conflict (user_id) do update
       set availability = excluded.availability,
           expected_wait_minutes = excluded.expected_wait_minutes,
           schedule_enabled = excluded.schedule_enabled,
           schedule_open = excluded.schedule_open,
           schedule_close = excluded.schedule_close,
           available_days = excluded.available_days,
           timezone = excluded.timezone,
           max_waiting = excluded.max_waiting,
           updated_at = now()
     returning *`,
    [
      userId,
      next.availability,
      next.expectedWaitMinutes,
      next.scheduleEnabled,
      next.scheduleOpen,
      next.scheduleClose,
      next.availableDays.join(","),
      next.timezone,
      next.maxWaiting,
    ]
  );
  return shapeSettings(row);
}

/* Minutes since midnight in the business's own timezone, and the weekday there.
   This is what makes "open 09:00–17:00" mean the customer's clock, not the
   server's. */
export function localClock(settings, at = new Date()) {
  const timeZone = asTimezone(settings.timezone);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(at);
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const weekday = Math.max(0, days.indexOf(get("weekday")));
  const hour = Number(get("hour") || 0) % 24;
  const minute = Number(get("minute") || 0);
  return { weekday, minutes: hour * 60 + minute };
}

const toMinutes = (value) => {
  const [hour, minute] = String(value || "00:00").split(":").map(Number);
  return (Number(hour) || 0) * 60 + (Number(minute) || 0);
};

/* Combines the manual switch with the weekly schedule. A business that set
   "unavailable" is never advertised as available, even inside its opening
   hours. */
export function availabilityNow(settings, at = new Date()) {
  if (settings.availability === "unavailable") {
    return { state: "unavailable", scheduled: false, reason: "manual" };
  }
  if (!settings.scheduleEnforced) {
    return {
      state: settings.availability === "temporarily_unavailable" ? "temporarily_unavailable" : "available",
      scheduled: true,
      reason: "",
    };
  }
  const clock = localClock(settings, at);
  const open = toMinutes(settings.scheduleOpen);
  const close = toMinutes(settings.scheduleClose);
  /* Opening hours that cross midnight ("22:00"–"02:00") are supported. */
  const withinHours =
    open === close ? true : open < close ? clock.minutes >= open && clock.minutes < close : clock.minutes >= open || clock.minutes < close;
  const scheduled = settings.availableDays.includes(clock.weekday) && withinHours;
  if (!scheduled) {
    return { state: "unavailable", scheduled: false, reason: "schedule" };
  }
  if (settings.availability === "temporarily_unavailable") {
    return { state: "temporarily_unavailable", scheduled: true, reason: "manual" };
  }
  return { state: "available", scheduled: true, reason: "" };
}

export async function waitingCount(userId) {
  const row = await one(
    `select count(*)::int as count
       from conversations
      where user_id = $1 and status = 'human_requested' and human_expired_at is null`,
    [userId]
  );
  return Number(row?.count || 0);
}

/* A request that reached its expected connection time and was never accepted is
   a missed request. It is NOT resolved: the visitor can keep waiting, or leave
   details, and the business can still accept it. The owner is alerted once. */
export async function expireWaitingRequests(userId = "") {
  const rows = await query(
    `update conversations
        set human_expired_at = coalesce(human_expired_at, human_expires_at, now()),
            updated_at = now()
      where status = 'human_requested'
        and human_expired_at is null
        and human_expires_at is not null
        and human_expires_at <= now()
        ${userId ? "and user_id = $1" : ""}
      returning id, user_id, visitor_name, visitor_email, visitor_phone`,
    userId ? [userId] : []
  );

  for (const row of rows.slice(0, 25)) {
    try {
      await createNotification({
        userId: row.user_id,
        kind: "human_missed",
        level: "warning",
        title: "Human support request timed out",
        body: "Nobody accepted the visitor's request within the expected time. The visitor may leave their details.",
        link: `/dashboard?tab=live&filter=missed&conversation=${row.id}`,
        conversationId: row.id,
        dedupeKey: `human-missed:${row.id}`,
        emailSubject: "A human support request timed out",
        emailText: [
          "A website visitor asked for a person and nobody accepted the request before the expected connection time.",
          row.visitor_name ? `Visitor: ${row.visitor_name}` : "Visitor: name not given",
          row.visitor_email ? `Email: ${row.visitor_email}` : "",
          row.visitor_phone ? `Phone: ${row.visitor_phone}` : "",
          "Open the Missed requests view in Live Chat. The request is still open — you can accept it or contact the visitor.",
        ]
          .filter(Boolean)
          .join("\n"),
        pushBody: "A human support request timed out and is waiting in Missed requests.",
        tag: `sbd-human-missed-${row.id}`,
        forcePush: true,
      });
    } catch (error) {
      console.error(`[support] missed-request notification failed for ${row.id}: ${error.message}`);
    }
  }
  return rows.length;
}

export function startSupportQueueSweeper(intervalMs = 30000) {
  const tick = () => {
    expireWaitingRequests().catch((error) =>
      console.error(`[support] queue sweep failed: ${error.message}`)
    );
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  setTimeout(tick, 5000).unref?.();
  return timer;
}
