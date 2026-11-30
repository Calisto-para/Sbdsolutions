import { useEffect, useState } from "react";
import { api } from "../../lib/api";

const when = (value) => (value ? new Date(value).toLocaleDateString("en-GB", { dateStyle: "medium" }) : "—");

function CancelModal({ row, onCancel, onClose }) {
  const [mode, setMode] = useState("end_of_period");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const handleCancel = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const data = await api(`/admin/subscriptions/${row.userId}/cancel`, {
        method: "POST",
        body: { mode, service: "website_ai" },
      });
      setNotice(data.message || "Cancelled");
      onCancel();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const periodEnd = row.currentPeriodEnd ? new Date(row.currentPeriodEnd).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "—";

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Cancel subscription</h3>
          <button type="button" className="modal-close" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">
          <p className="modal-customer">{row.customer.name} — {row.customer.email}</p>
          <p className="modal-plan">{row.planName} · {row.currency} {row.price.toFixed(2)}</p>

          <div className="cancel-options">
            <label className={`cancel-option ${mode === "end_of_period" ? "selected" : ""}`}>
              <input
                type="radio"
                name="cancelMode"
                value="end_of_period"
                checked={mode === "end_of_period"}
                onChange={() => setMode("end_of_period")}
              />
              <div className="cancel-option-content">
                <div className="cancel-option-title">Cancel at end of billing period</div>
                <div className="cancel-option-desc">
                  Stops the next renewal. The Website AI assistant stays available until {periodEnd}.
                  Access ends automatically when the paid period expires. The widget keeps working until then.
                </div>
              </div>
            </label>
            <label className={`cancel-option ${mode === "immediately" ? "selected" : ""}`}>
              <input
                type="radio"
                name="cancelMode"
                value="immediately"
                checked={mode === "immediately"}
                onChange={() => setMode("immediately")}
              />
              <div className="cancel-option-content">
                <div className="cancel-option-title">Cancel immediately</div>
                <div className="cancel-option-desc">
                  Blocks AI responses right now. The widget will show "This AI assistant is temporarily unavailable."
                  Message input and sending are disabled. No further renewals or charges.
                </div>
              </div>
            </label>
          </div>

          {error ? <div className="form-alert form-alert--error">{error}</div> : null}
          {notice ? <div className="form-alert">{notice}</div> : null}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn--outline" onClick={onClose}>Cancel</button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={handleCancel}
            disabled={busy}
          >
            {busy ? " Cancelling…" : mode === "end_of_period" ? "Cancel at end of period" : "Cancel immediately"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function AdminSubscriptions() {
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState([]);
  const [plans, setPlans] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [cancelModal, setCancelModal] = useState(null);

  const load = async () => {
    try {
      const data = await api(`/admin/subscriptions?status=${encodeURIComponent(status)}&q=${encodeURIComponent(q)}`);
      setRows(data.subscriptions || []);
      setPlans(data.plans || []);
    } catch (err) {
      setError(err.message);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const change = async (row, patch) => {
    setBusy(row.userId);
    setError("");
    setNotice("");
    try {
      const data = await api(`/admin/subscriptions/${row.userId}`, { method: "PATCH", body: patch });
      setNotice(`${row.customer.name}: ${data.message || "updated"}`);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const openCancelModal = (row) => {
    setCancelModal(row);
    setError("");
    setNotice("");
  };

  const closeCancelModal = () => {
    setCancelModal(null);
  };

  const handleCancelComplete = () => {
    setCancelModal(null);
    load();
  };

  return (
    <div className="dash-stack">
      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Subscriptions</h2>
            <p>
              Live subscription records. Changing a plan or status here updates the customer’s account immediately and
              is written to the audit log.
            </p>
          </div>
          <div className="admin-filters">
            <select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter by status">
              {["", "active", "canceled", "past_due", "expired"].map((value) => (
                <option key={value || "all"} value={value}>{value ? value : "All statuses"}</option>
              ))}
            </select>
            <input
              value={q}
              onChange={(event) => setQ(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") load(); }}
              placeholder="Search name or email"
              aria-label="Search subscriptions"
            />
            <button type="button" className="btn btn--outline btn--sm" onClick={load}>Search</button>
          </div>
        </div>

        {error ? <div className="form-alert form-alert--error">{error}</div> : null}
        {notice ? <div className="form-alert">{notice}</div> : null}

        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>Customer</th>
                <th>Plan</th>
                <th>Price</th>
                <th>Status</th>
                <th>Renews / ends</th>
                <th>Credits</th>
                <th>Change</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr><td colSpan={7}>No subscriptions match this filter.</td></tr>
              ) : rows.map((row) => (
                <tr key={row.userId}>
                  <td>
                    {row.customer.name}
                    <small>{row.customer.email}</small>
                  </td>
                  <td>{row.planName}</td>
                  <td>{row.currency} {row.price.toFixed(2)}</td>
                  <td><span className={`ticket-status ticket-status--${row.status === "active" ? "open" : row.status === "resolved" ? "resolved" : "pending"}`}>{row.status}</span></td>
                  <td>{when(row.currentPeriodEnd)}</td>
                  <td>{row.creditsUsed.toLocaleString()}{row.creditLimit ? ` / ${row.creditLimit.toLocaleString()}` : ""}</td>
                  <td>
                    <div className="admin-filters">
                      {row.status === "active" ? (
                        <button
                          type="button"
                          className="btn btn--outline btn--sm btn--danger"
                          onClick={() => openCancelModal(row)}
                          disabled={busy === row.userId}
                        >
                          Cancel
                        </button>
                      ) : (
                        <select
                          value={row.status}
                          disabled={busy === row.userId}
                          onChange={(event) => change(row, { status: event.target.value })}
                          aria-label={`Status for ${row.customer.name}`}
                        >
                          {["active", "past_due", "expired"].map((value) => (
                            <option key={value} value={value}>{value}</option>
                          ))}
                        </select>
                      )}
                      <select
                        value={row.planId}
                        disabled={busy === row.userId}
                        onChange={(event) => change(row, { planId: event.target.value })}
                        aria-label={`Plan for ${row.customer.name}`}
                      >
                        {plans.map((plan) => (
                          <option key={plan.id} value={plan.id}>{plan.name}</option>
                        ))}
                      </select>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="ticket-meta">
          Cancel-at-period-end and renewal dates are preserved; changing a plan does not reset the customer's used
          credits or billing period.
        </p>

      {cancelModal && (
        <CancelModal
          row={cancelModal}
          onCancel={handleCancelComplete}
          onClose={closeCancelModal}
        />
      )}
      </section>
    </div>
  );
}
