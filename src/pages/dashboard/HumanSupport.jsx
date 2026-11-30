import { useEffect, useState } from "react";
import { api } from "../../lib/api";

/* Human support settings for this business only.
 *
 * Every value is stored against the signed-in account on the server; this page
 * never sends an account id, so there is nothing a customer could tamper with
 * to read or change another business's availability.
 */

const AVAILABILITY = [
  { value: "available", label: "Available", note: "Visitors can request a person and see the live countdown." },
  {
    value: "temporarily_unavailable",
    label: "Temporarily unavailable",
    note: "Visitors can still request a person, but are warned the team may take longer.",
  },
  {
    value: "unavailable",
    label: "Unavailable",
    note: "Visitors are asked to leave their contact details instead of waiting.",
  },
];

const WAITS = [5, 10, 15, 20];
const DAYS = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 0, label: "Sun" },
];

const empty = {
  availability: "available",
  expectedWaitMinutes: 5,
  /* Off by default: opening hours are opt-in, so saving this page can never
     close the queue (and hide the visitor countdown) by accident. */
  scheduleEnabled: false,
  scheduleOpen: "09:00",
  scheduleClose: "17:00",
  availableDays: [1, 2, 3, 4, 5],
  timezone: "UTC",
  maxWaiting: 0,
};

const labelFor = (value) => AVAILABILITY.find((item) => item.value === value)?.label || value;
const dayNames = (days) =>
  days.length === 7 ? "Every day" : days.map((day) => DAYS.find((item) => item.value === day)?.label).filter(Boolean).join(", ");

export default function HumanSupport() {
  const [form, setForm] = useState(empty);
  const [saved, setSaved] = useState(empty);
  const [effective, setEffective] = useState(null);
  const [waiting, setWaiting] = useState(0);
  const [customWait, setCustomWait] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const apply = (settings) => {
    const next = { ...empty, ...settings };
    setForm(next);
    setSaved(settings);
    setCustomWait(!WAITS.includes(Number(next.expectedWaitMinutes)));
  };

  useEffect(() => {
    api("/live/support-settings")
      .then((data) => {
        apply(data.settings || empty);
        setEffective(data.effective || null);
        setWaiting(data.waiting || 0);
      })
      .catch((err) => setError(err.message));
  }, []);

  const set = (patch) => setForm((current) => ({ ...current, ...patch }));

  const toggleDay = (day) =>
    setForm((current) => {
      const has = current.availableDays.includes(day);
      const days = has ? current.availableDays.filter((value) => value !== day) : [...current.availableDays, day];
      return { ...current, availableDays: days.sort((a, b) => a - b) };
    });

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api("/live/support-settings", {
        method: "PUT",
        body: {
          availability: form.availability,
          expectedWaitMinutes: Math.max(1, Math.min(180, Number(form.expectedWaitMinutes) || 5)),
          scheduleEnabled: Boolean(form.scheduleEnabled),
          scheduleOpen: form.scheduleOpen,
          scheduleClose: form.scheduleClose,
          availableDays: form.availableDays,
          timezone: form.timezone,
          maxWaiting: Math.max(0, Number(form.maxWaiting) || 0),
        },
      });
      apply(result.settings);
      setNotice(result.message || "Human support settings saved.");
      api("/live/support-settings")
        .then((data) => {
          setEffective(data.effective || null);
          setWaiting(data.waiting || 0);
        })
        .catch(() => {});
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dash-stack">
      {error ? <div className="form-alert form-alert--error">{error}</div> : null}
      {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}

      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Human support settings</h2>
            <p className="ticket-meta">
              These settings apply to your business only. Visitors see the expected connection time in the chat, and
              the countdown stops the moment somebody accepts the request.
            </p>
          </div>
          <span className={`admin-pill${form.availability === "available" ? "" : " admin-pill--muted"}`}>
            {labelFor(saved.availability)}
          </span>
        </div>

        <div className="support-current">
          <div>
            <span>Expected connection time</span>
            <strong>{saved.expectedWaitMinutes} minutes</strong>
          </div>
          <div>
            <span>Schedule</span>
            <strong>
              {saved.scheduleEnabled ? `${saved.scheduleOpen}–${saved.scheduleClose}` : "Not used — always available"}
            </strong>
          </div>
          <div>
            <span>Days</span>
            <strong>{saved.scheduleEnabled ? dayNames(saved.availableDays || []) : "Every day"}</strong>
          </div>
          <div>
            <span>Time zone</span>
            <strong>{saved.timezone}</strong>
          </div>
          <div>
            <span>Queue limit</span>
            <strong>{saved.maxWaiting ? `${saved.maxWaiting} waiting` : "No limit"}</strong>
          </div>
          <div>
            <span>Waiting now</span>
            <strong>{waiting}</strong>
          </div>
          <div>
            <span>Visitors get now</span>
            <strong>
              {effective
                ? effective.state === "available"
                  ? "Countdown"
                  : effective.state === "temporarily_unavailable"
                    ? "Countdown (delayed team)"
                    : "Contact details only"
                : "—"}
            </strong>
          </div>
        </div>

        {effective && form.availability === "available" && effective.state === "unavailable" ? (
          <div className="form-alert form-alert--error">
            Your saved opening hours are closed right now, so visitors are asked for contact details and see no
            countdown even though availability is “Available”. Turn off “Use my weekly schedule” below or widen the
            hours.
          </div>
        ) : null}

        <form className="dash-stack" onSubmit={save}>
          <div className="support-grid">
            <label>
              Availability
              <select value={form.availability} onChange={(event) => set({ availability: event.target.value })}>
                {AVAILABILITY.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Custom expected time (minutes)
              <input
                id="human-wait-input"
                type="number"
                min="1"
                max="180"
                value={form.expectedWaitMinutes}
                onChange={(event) => {
                  setCustomWait(!WAITS.includes(Number(event.target.value)));
                  set({ expectedWaitMinutes: event.target.value });
                }}
              />
            </label>
            <label>
              Opening time
              <input
                type="time"
                value={form.scheduleOpen}
                disabled={!form.scheduleEnabled}
                onChange={(event) => set({ scheduleOpen: event.target.value })}
              />
            </label>
            <label>
              Closing time
              <input
                type="time"
                value={form.scheduleClose}
                disabled={!form.scheduleEnabled}
                onChange={(event) => set({ scheduleClose: event.target.value })}
              />
            </label>
            <label>
              Time zone
              <input value={form.timezone} onChange={(event) => set({ timezone: event.target.value })} placeholder="e.g. Africa/Lagos" />
            </label>
            <label>
              Maximum customers waiting
              <input
                type="number"
                min="0"
                max="500"
                value={form.maxWaiting}
                onChange={(event) => set({ maxWaiting: event.target.value })}
              />
              <span className="ticket-meta">0 means no limit. Beyond the limit, visitors are asked for contact details.</span>
            </label>
          </div>

          <div className="support-waits">
            <span className="ticket-meta">Quick choices</span>
            <div className="support-chip-row">
              {WAITS.map((minutes) => (
                <button
                  key={minutes}
                  type="button"
                  className={`support-chip${Number(form.expectedWaitMinutes) === minutes ? " is-active" : ""}`}
                  onClick={() => {
                    setCustomWait(false);
                    set({ expectedWaitMinutes: minutes });
                  }}
                >
                  {minutes} min
                </button>
              ))}
              <button
                type="button"
                className={`support-chip${customWait ? " is-active" : ""}`}
                onClick={() => {
                  setCustomWait(true);
                  document.getElementById("human-wait-input")?.focus();
                }}
              >
                Custom
              </button>
            </div>
          </div>

          <label className="support-toggle">
            <input
              type="checkbox"
              checked={Boolean(form.scheduleEnabled)}
              onChange={(event) => set({ scheduleEnabled: event.target.checked })}
            />
            <span>
              <strong>Use my weekly schedule</strong>
              <small>
                Off means visitors can request a person and see the countdown whenever availability is
                “Available”. On means requests outside these hours are asked for contact details instead.
              </small>
            </span>
          </label>

          <fieldset className="support-days" disabled={!form.scheduleEnabled}>
            <legend>Available days</legend>
            <div className="support-chip-row">
              {DAYS.map((day) => (
                <button
                  key={day.value}
                  type="button"
                  className={`support-chip${form.availableDays.includes(day.value) ? " is-active" : ""}`}
                  onClick={() => toggleDay(day.value)}
                  aria-pressed={form.availableDays.includes(day.value)}
                >
                  {day.label}
                </button>
              ))}
            </div>
          </fieldset>

          <p className="panel-note">
            {AVAILABILITY.find((item) => item.value === form.availability)?.note}
            {form.availability === "temporarily_unavailable"
              ? " Visitors still see the countdown, with a warning."
              : ""}
          </p>

          <div className="panel-actions">
            <button className="btn btn--primary" type="submit" disabled={busy}>
              {busy ? "Saving…" : "Save support settings"}
            </button>
            <button
              className="btn btn--ghost"
              type="button"
              onClick={() => set({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" })}
            >
              Use this browser’s time zone
            </button>
          </div>
        </form>
      </section>

      <section className="panel">
        <h2>How the handover works</h2>
        <ul className="support-steps">
          <li>A visitor taps <strong>Talk to a Human</strong> in your website chat.</li>
          <li>The request is saved immediately and appears under <strong>Unified inbox → Waiting for human</strong>.</li>
          <li>Your phone gets a notification straight away (when phone notifications are enabled).</li>
          <li>The visitor sees a live countdown based on the expected connection time above.</li>
          <li>
            Press <strong>Accept Request</strong> to join the chat. The countdown stops and the visitor is told a team
            member joined.
          </li>
          <li>
            If nobody accepts in time, the request moves to <strong>Missed requests</strong> — never marked resolved —
            and the visitor can leave contact details or keep waiting.
          </li>
        </ul>
      </section>
    </div>
  );
}
