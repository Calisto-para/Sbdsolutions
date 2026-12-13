import { useEffect, useState } from "react";
import { api } from "../../lib/api";

const number = (value) => Number(value || 0).toLocaleString("en-GB");
const limitText = (limit) => (limit == null ? "No fixed limit" : number(limit));

/* Small operator section for the provider-free WhatsApp channel. The operator
   switches WhatsApp on, picks one of the WhatsApp plans, records the business
   number, sees the reply counter against the plan limit, resets the month and
   stops the channel. No provider is contacted. */
export default function AdminWhatsApp() {
  const [data, setData] = useState(null);
  const [users, setUsers] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [form, setForm] = useState({ userId: "", planId: "", businessNumber: "" });

  const load = () => {
    setError("");
    return api("/admin/whatsapp")
      .then((next) => {
        setData(next);
        setForm((current) => ({
          ...current,
          planId: current.planId || next.plans?.[0]?.id || "",
        }));
      })
      .catch((err) => setError(err.message));
  };

  useEffect(() => {
    load();
    api("/admin/users")
      .then((next) => setUsers(next.users || []))
      .catch(() => {});
  }, []);

  const act = async (key, path, options = {}) => {
    setBusy(key);
    setError("");
    setNotice("");
    try {
      const result = await api(path, options);
      setNotice(result.message || "Saved.");
      await load();
      return result;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy("");
    }
  };

  const enable = async (event) => {
    event.preventDefault();
    if (!form.userId || !form.planId || form.businessNumber.trim().length < 5) {
      setError("Choose the account and the plan, and enter the WhatsApp business number.");
      return;
    }
    const result = await act("enable", "/admin/whatsapp", {
      method: "POST",
      body: {
        userId: form.userId,
        planId: form.planId,
        businessNumber: form.businessNumber.trim(),
      },
    });
    if (result) setForm((current) => ({ ...current, businessNumber: "" }));
  };

  const edit = (row) => {
    setForm({ userId: row.userId, planId: row.plan.id, businessNumber: row.businessNumber });
    window.scrollTo(0, 0);
  };

  if (error && !data) return <div className="form-alert form-alert--error">{error}</div>;
  if (!data) return <div className="dash-loading">Loading WhatsApp channels…</div>;

  return (
    <div className="dash-stack">
      {error ? <div className="form-alert form-alert--error">{error}</div> : null}
      {notice ? <div className="form-alert">{notice}</div> : null}

      <section className="panel">
        <div className="panel-head">
          <h2>Switch WhatsApp on</h2>
          <p className="panel-note">
            Pick one of the WhatsApp plans. These plans are separate from the website plans and have no SBD AI credit
            allowance. No provider is connected yet.
          </p>
        </div>
        <form className="dash-form" onSubmit={enable}>
          <div className="field">
            <label htmlFor="wa-account">Customer account</label>
            <select
              id="wa-account"
              value={form.userId}
              onChange={(event) => setForm({ ...form, userId: event.target.value })}
              required
            >
              <option value="">Choose an account</option>
              {users.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.fullName} — {user.email}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="wa-plan">WhatsApp plan</label>
            <select
              id="wa-plan"
              value={form.planId}
              onChange={(event) => setForm({ ...form, planId: event.target.value })}
              required
            >
              {data.plans.map((plan) => (
                <option key={plan.id} value={plan.id}>
                  {plan.name} — ${plan.price.toFixed(2)}/month
                </option>
              ))}
            </select>
          </div>
          <div className="field field--full">
            <label htmlFor="wa-number">WhatsApp business number</label>
            <input
              id="wa-number"
              value={form.businessNumber}
              onChange={(event) => setForm({ ...form, businessNumber: event.target.value })}
              placeholder="+234 906 392 4288"
              maxLength={40}
              required
            />
          </div>
          <button className="btn btn--primary btn--sm" type="submit" disabled={busy === "enable"}>
            {busy === "enable" ? "Saving…" : "Turn WhatsApp on"}
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>WhatsApp channels</h2>
          <p className="panel-note">
            Replies used is checked against the plan reply limit. Customers used is checked against the plan customer
            limit. The shared rule also needs a paid plan and an account that is not deactivated.
          </p>
        </div>
        {data.channels.length ? (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>Number</th>
                  <th>Plan</th>
                  <th>Replies used</th>
                  <th>Customers used</th>
                  <th>State</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.channels.map((row) => (
                  <tr key={row.userId}>
                    <td>
                      <strong>{row.customer}</strong>
                      <span>{row.email}</span>
                    </td>
                    <td>{row.businessNumber}</td>
                    <td>
                      {row.plan.name}
                      <span>${row.plan.price.toFixed(2)}/month</span>
                    </td>
                    <td>
                      {number(row.repliesUsed)} / {limitText(row.plan.replyLimit)}
                      {row.repliesLeft != null ? <span>{number(row.repliesLeft)} left</span> : null}
                    </td>
                    <td>
                      {number(row.customersUsed)} / {limitText(row.plan.customerLimit)}
                    </td>
                    <td>
                      <span className={`admin-pill${row.status === "active" ? "" : " admin-pill--muted"}`}>
                        {row.status === "active" ? "On" : "Stopped"}
                      </span>
                      <span className="admin-stat-note">
                        {row.canReply ? "Can reply now" : row.reason || "Cannot reply"}
                      </span>
                    </td>
                    <td>
                      <div className="admin-detail-actions">
                        <button type="button" className="panel-link" onClick={() => edit(row)}>
                          Change
                        </button>
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          disabled={busy === `reset-${row.userId}`}
                          onClick={() => act(`reset-${row.userId}`, `/admin/whatsapp/${row.userId}/reset-replies`, { method: "POST" })}
                        >
                          Reset replies
                        </button>
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm btn--danger"
                          disabled={row.status !== "active" || busy === `stop-${row.userId}`}
                          onClick={() => {
                            if (!window.confirm(`Stop WhatsApp for ${row.customer}?`)) return;
                            act(`stop-${row.userId}`, `/admin/whatsapp/${row.userId}/stop`, { method: "POST" });
                          }}
                        >
                          Stop
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty">No account has WhatsApp on yet.</div>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>WhatsApp plans</h2>
        </div>
        <dl className="admin-facts">
          {data.plans.map((plan) => (
            <div key={plan.id}>
              <dt>{plan.name}</dt>
              <dd>
                ${plan.price.toFixed(2)}/month · {limitText(plan.replyLimit)} replies ·{" "}
                {limitText(plan.customerLimit)} customers
              </dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}
