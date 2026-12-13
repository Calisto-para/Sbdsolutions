import { useEffect, useState } from "react";
import { api } from "../../lib/api";

/* The due time is shown with its clock time: renewal and expiry are clock
   events, so the exact moment the plan ends is what the operator needs. */
const when = (value) =>
  value
    ? new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })
    : "—";

const STATUS_LABEL = { active: "Active", past_due: "Past due", expired: "Expired", canceled: "Cancelled", deactivated: "Deactivated by operator" };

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

/* The real expiry data behind one account, so "why does this still show
   active?" is answered from the row itself instead of a guess. Everything is
   the operator's server time, because expiry is judged against it. */
function ExpiryModal({ row, onClose, onChanged }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyOffer, setBusyOffer] = useState("");
  const [resync, setResync] = useState(null);

  useEffect(() => {
    let alive = true;
    api(`/admin/subscriptions/${row.userId}/expiry`)
      .then((payload) => { if (alive) setData(payload); })
      .catch((err) => { if (alive) setError(err.message); });
    return () => { alive = false; };
  }, [row.userId]);

  const sub = data?.subscription;

  /* Ending or restoring one agreement names that agreement. It never sends
     the customer id alone, and it never touches another agreement. */
  const act = async (offer, status) => {
    setBusyOffer(offer.id);
    setError("");
    setNotice("");
    try {
      const result = await api(`/admin/subscriptions/${row.userId}`, {
        method: "PATCH",
        body: {
          status,
          agreementId: offer.id,
          reason: status === "active" ? "Agreement reactivated by administrator" : "",
        },
      });
      setNotice(result.message || "Agreement updated.");
      const payload = await api(`/admin/subscriptions/${row.userId}/expiry`);
      setData(payload);
      onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyOffer("");
    }
  };

  /* Re-sync this one account against its real payments and agreement dates.
     The first call changes nothing; the second applies exactly what was
     listed, so an operator sees the changes before they happen. */
  const runResync = async (dryRun) => {
    setBusyOffer("resync");
    setError("");
    setNotice("");
    try {
      const result = await api(`/admin/subscriptions/${row.userId}/resync`, {
        method: "POST",
        body: { dryRun },
      });
      setResync(result);
      if (!dryRun) {
        setNotice(result.message || "Account re-synced.");
        setData(await api(`/admin/subscriptions/${row.userId}/expiry`));
        onChanged?.();
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyOffer("");
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal modal--wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Expiry data</h3>
          <button type="button" className="modal-close" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">
          <p className="modal-customer">{row.customer.name} — {row.customer.email}</p>
          {error ? <div className="form-alert form-alert--error">{error}</div> : null}
          {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}
          {!data && !error ? <p className="ticket-meta">Reading the account…</p> : null}

          {data ? (
            <>
              <p className="ticket-meta">Server time now: <strong>{when(data.serverNow)}</strong></p>

              <h4>Subscription</h4>
              {sub ? (
                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <tbody>
                      <tr><td>Stored status</td><td>{sub.storedStatus}</td></tr>
                      <tr><td>State from the due time</td><td><strong>{sub.effectiveStatus}</strong></td></tr>
                      <tr><td>Exact due time</td><td>{when(sub.currentPeriodEnd)}</td></tr>
                      <tr><td>Due time passed?</td><td>{sub.periodOpen ? "No — still inside the paid period" : "Yes — the period has ended"}</td></tr>
                      <tr><td>Plan</td><td>{sub.planName}{sub.oneOffCarrier ? " (one-off carrier)" : ""}</td></tr>
                      <tr><td>AI switched on</td><td>{sub.aiEnabled ? "Yes" : "No"}</td></tr>
                      <tr><td>AI access right now</td><td>{data.aiAccess ? "Enabled" : `Blocked (${data.accessReason})`}</td></tr>
                      <tr><td>Credits used / limit</td><td>{sub.creditsUsed.toLocaleString()} / {sub.creditLimit == null ? "no plan allowance" : sub.creditLimit.toLocaleString()}</td></tr>
                      <tr><td>Carried-forward credits</td><td>{Number(sub.carriedForwardCredits || 0).toLocaleString()}</td></tr>
                      <tr><td>Purchased / granted balance</td><td>{sub.bonusCredits.toLocaleString()}</td></tr>
                      <tr>
                        <td>Spendable right now</td>
                        <td>
                          <strong>{Number(data.credits?.spendableNow || 0).toLocaleString(undefined, { maximumFractionDigits: 3 })} credits</strong>
                          <small>{data.credits?.state}</small>
                        </td>
                      </tr>
                      <tr><td>Cancel at period end</td><td>{sub.cancelAtPeriodEnd ? "Yes" : "No"}</td></tr>
                      <tr><td>Row last updated</td><td>{when(sub.updatedAt)}</td></tr>
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="ticket-meta">This account has no subscription row, so it has no paid access at all.</p>
              )}

              <h4>Credits by source</h4>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr><th>Source</th><th>Credits</th><th>Spendable now</th></tr>
                  </thead>
                  <tbody>
                    {(data.credits?.sources || []).map((source, index) => (
                      <tr key={index}>
                        <td>{source.name}</td>
                        <td>{Number(source.credits || 0).toLocaleString(undefined, { maximumFractionDigits: 3 })}</td>
                        <td>{source.spendable ? "Yes" : "No"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {data.carrier && sub?.oneOffCarrier ? (
                <>
                  <h4>Which date governs</h4>
                  <p className="ticket-meta">
                    The one-off carrier row uses the true latest live engagement end.
                    Row end: <strong>{when(data.carrier.rowEnd)}</strong>. Latest live engagement end:{" "}
                    <strong>{data.carrier.latestLiveEnd ? when(data.carrier.latestLiveEnd) : "no live engagement"}</strong>.{" "}
                    {data.carrier.aligned ? "They agree." : "They differ. Run \"Check this account\" to align the row."}
                  </p>
                </>
              ) : null}

              <h4>Why it reads this way</h4>
              <ul>
                {(data.explain || []).map((line, index) => <li key={index}>{line}</li>)}
              </ul>

              <h4>Custom offers ({(data.offers || []).length})</h4>
              {(data.offers || []).length === 0 ? (
                <p className="ticket-meta">No custom offers on this account.</p>
              ) : (
                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>Offer</th>
                        <th>Payment</th>
                        <th>Term</th>
                        <th>Term end</th>
                        <th>Live now</th>
                        <th>Grant state</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(data.offers || []).map((offer) => (
                        <tr key={offer.id}>
                          <td>
                            {offer.name}
                            <small>{offer.currency} {offer.price.toFixed(2)} · {offer.billingPeriod}</small>
                          </td>
                          <td>{offer.status}</td>
                          <td>
                            {offer.termDays == null ? "not set" : `${offer.termDays} day(s)`}
                            <small>activated {when(offer.activatedAt)}</small>
                            {offer.offerValidUntil ? <small>offer valid until {when(offer.offerValidUntil)}</small> : null}
                          </td>
                          <td>
                            {when(offer.computedEnd)}
                            <small>{offer.termEndsAt ? "stored term end" : "computed from activation"}</small>
                            {offer.endedAt ? (
                              <small>
                                {offer.endedReason === "term"
                                  ? `ended at its agreed term ${when(offer.endedAt)}`
                                  : offer.endedEarly
                                    ? `ended early by operator ${when(offer.endedAt)} · ${offer.daysEarly} day(s) before term end`
                                    : `closed by operator ${when(offer.endedAt)}`}
                              </small>
                            ) : null}
                          </td>
                          <td>
                            <span className={`admin-pill${offer.live ? "" : " admin-pill--muted"}`}>
                              {offer.live ? "Yes" : "No"}
                            </span>
                          </td>
                          <td>
                            {offer.grantState}
                            <small>
                              {offer.credits.toLocaleString()} granted
                              {offer.creditsRemaining == null ? "" : ` · ${offer.creditsRemaining.toLocaleString()} left in this grant`}
                              {offer.grantedCreditsExpiredAt ? ` · settled ${when(offer.grantedCreditsExpiredAt)}` : ""}
                            </small>
                          </td>
                          <td>
                            {offer.status === "paid" ? (
                              offer.endedAt ? (
                                <button
                                  type="button"
                                  className="btn btn--outline btn--sm"
                                  disabled={busyOffer === offer.id}
                                  onClick={() => act(offer, "active")}
                                >
                                  {busyOffer === offer.id ? "Restoring…" : "Reactivate this agreement"}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn--outline btn--sm btn--danger"
                                  disabled={busyOffer === offer.id}
                                  onClick={() => act(offer, "expired")}
                                >
                                  {busyOffer === offer.id ? "Ending…" : "End this agreement"}
                                </button>
                              )
                            ) : (
                              <span className="ticket-meta">Not paid</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <h4>Check this account against its payments</h4>
              <p className="ticket-meta">
                Lists what would change, without changing it. Verified payments, an operator&apos;s stated
                activation reason and every credit balance are never touched.
              </p>
              <button
                type="button"
                className="btn btn--outline btn--sm"
                disabled={busyOffer === "resync"}
                onClick={() => runResync(true)}
              >
                {busyOffer === "resync" && resync?.dryRun !== false ? "Checking…" : "Check this account"}
              </button>
              {resync ? (
                <div className="ticket-meta" style={{ marginTop: 10 }}>
                  <p><strong>{resync.message}</strong></p>
                  {(resync.actions || []).length ? (
                    <ul>
                      {resync.actions.map((item, index) => <li key={index}>{item.detail}</li>) }
                    </ul>
                  ) : null}
                  {resync.dryRun && (resync.actions || []).length ? (
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      disabled={busyOffer === "resync"}
                      onClick={() => runResync(false)}
                    >
                      {busyOffer === "resync" ? "Applying…" : `Apply these ${resync.actions.length} change(s)`}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn--outline" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

/* Activating an account with no verified payment is an explicit grant, so the
   administrator records why. The server refuses the change without it. */
function ActivationModal({ row, onDone, onClose }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    if (reason.trim().length < 6) {
      setError("Give a short reason (at least 6 characters) for this manual activation.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const data = await api(`/admin/subscriptions/${row.userId}`, {
        method: "PATCH",
        body: { status: "active", reason: reason.trim() },
      });
      onDone(data.message);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Activate without a verified payment</h3>
          <button type="button" className="modal-close" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">
          <p className="modal-customer">{row.customer.name} — {row.customer.email}</p>
          <div className="form-alert form-alert--warning">
            This account has no verified plan payment on record. Activating it grants Website AI access without
            payment, so the reason is stored with your administrator account in the audit log.
          </div>
          <label className="field">
            <span>Reason for activation</span>
            <textarea
              rows={3}
              maxLength={300}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="e.g. Complimentary month agreed with the customer on 2 Dec; bank transfer verified manually."
            />
          </label>
          {error ? <div className="form-alert form-alert--error">{error}</div> : null}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn--outline" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn--primary" onClick={submit} disabled={busy}>
            {busy ? "Activating…" : "Activate and record reason"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* Changing a status is a real subscription change, so the operator confirms
   first: an Expired change ends the paid period and any running agreement
   immediately; an Active change restores the paid period and the plan's
   allowances. */
function StatusChangeModal({ row, nextStatus, onApply, onCancel }) {
  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <h3>Change status</h3>
          <button type="button" className="modal-close" onClick={onCancel}>×</button>
        </div>
        <div className="modal-body">
          <p className="modal-customer">{row.customer.name} — {row.customer.email}</p>
          <p>
            Current status: <strong>{STATUS_LABEL[row.status] || row.status}</strong>
          </p>
          <p>
            New status: <strong>{STATUS_LABEL[nextStatus] || nextStatus}</strong>
          </p>
          {nextStatus === "expired" ? (
            <p className="form-alert form-alert--warning">
              Ending the account closes only the standard plan&apos;s paid period:
              AI access from that plan stops. A custom agreement keeps its own
              term and services. To end an agreement, use Expiry data and choose
              the agreement. Ending an agreement early by hand keeps its granted
              credits; reaching its agreed end date withdraws the unspent part.
            </p>
          ) : null}
          {nextStatus === "deactivated" ? (
            <p className="form-alert form-alert--warning">
              Deactivating stops every paid service on this account now: the AI
              agent, the public widget, human support, new agents and seats,
              knowledge publishing and website sync. The plan, credits and data
              are kept, and nothing is withdrawn. Reactivate later in one step.
            </p>
          ) : null}
          {nextStatus === "active" ? (
            <p className="form-alert form-alert--warning">
              Activating restores the paid period and the plan's agent,
              customer and credit allowances. A repeated activation of an
              account inside its period does not add a new period.
            </p>
          ) : null}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn--outline" onClick={onCancel}>Cancel</button>
          <button type="button" className="btn btn--primary" onClick={onApply}>Apply</button>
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
  const [statusConfirm, setStatusConfirm] = useState(null);
  const [activationModal, setActivationModal] = useState(null);
  const [expiryModal, setExpiryModal] = useState(null);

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
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy("");
    }
  };

  const changeStatus = (row, nextStatus) => {
    if (nextStatus === "active" && !row.verifiedPayments) {
      setError("");
      setNotice("");
      setActivationModal(row);
      return;
    }
    /* Deactivation is account-wide, so it never names one agreement. */
    if (nextStatus !== "deactivated") {
      /* A custom plan or one-off carrier holds agreements. The request names
         the agreement that is in force, never the customer id alone. */
      if (row.customPlan && !row.customOffer?.id) {
        setError("Open Expiry data and choose the agreement to change. This plan has no agreement id to target.");
        return;
      }
    }
    setStatusConfirm({ row, nextStatus });
  };

  const applyStatusChange = async (row, nextStatus) => {
    const ok = await change(row, {
      status: nextStatus,
      agreementId: nextStatus === "deactivated" ? undefined : row.customPlan ? row.customOffer?.id : undefined,
      reason: nextStatus === "active" ? "Verified payment on file" : nextStatus === "deactivated" ? "Deactivated by operator" : "",
    });
    if (ok) setStatusConfirm(null);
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
              is written to the audit log. “AI access” is the effective state the customer actually has right now.
            </p>
          </div>
          <div className="admin-filters">
            <select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter by status">
              {["", "active", "canceled", "past_due", "expired", "deactivated"].map((value) => (
                <option key={value || "all"} value={value}>{value ? STATUS_LABEL[value] || value : "All statuses"}</option>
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
        {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}

        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>Customer</th>
                <th>Plan</th>
                <th>Price</th>
                <th>Status</th>
                <th>AI access</th>
                <th>Renews / ends</th>
                <th>Credits</th>
                <th>Change</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr><td colSpan={8}>No subscriptions match this filter.</td></tr>
              ) : rows.map((row) => {
                const status = row.status;
                return (
                <tr key={row.userId}>
                  <td>
                    {row.customer.name}
                    <small>{row.customer.email}</small>
                  </td>
                  <td>
                    {row.planName}
                    {row.customPlan ? (
                      <small className="ticket-meta">
                        Custom agreement{row.customOffer?.name ? ` · ${row.customOffer.name}` : ""}{row.customOffer?.billingPeriod ? ` · ${row.customOffer.billingPeriod}` : ""}
                      </small>
                    ) : null}
                  </td>
                  <td>{row.currency} {row.price.toFixed(2)}</td>
                  <td>
                    <select
                      className="admin-status-select"
                      value={status}
                      disabled={busy === row.userId}
                      onChange={(event) => changeStatus(row, event.target.value)}
                      aria-label={`Status for ${row.customer.name}`}
                    >
                      {["active", "past_due", "expired", "deactivated"].map((value) => (
                        <option key={value} value={value}>{STATUS_LABEL[value]}</option>
                      ))}
                      {status === "canceled" ? <option value="canceled">Cancelled</option> : null}
                    </select>
                  </td>
                  <td>
                    <span className={`admin-pill${row.aiAccess ? "" : " admin-pill--muted"}`}>
                      {row.aiAccess ? "Enabled" : "Blocked"}
                    </span>
                    {row.aiAccess ? null : (
                      <small className="ticket-meta">
                        {status === "canceled"
                          ? "Cancelled — no current paid period"
                          : status === "deactivated"
                            ? "Deactivated by operator — all services stopped"
                            : status === "past_due"
                              ? "Past due"
                              : status === "expired"
                                ? "Expired"
                                : "No active paid period"}
                      </small>
                    )}
                  </td>
                  <td>
                    {when(row.dueTime || row.currentPeriodEnd)}
                    {row.customPlan && row.customOffer ? (
                      <small className="ticket-meta">
                        {row.customOffer.activatedAt ? `agreement from ${when(row.customOffer.activatedAt)}` : ""}{row.customOffer.activatedAt ? " · " : ""}
                        {row.customOffer.live
                          ? "agreement term"
                          : row.customOffer.endedAt
                            ? "agreement closed by operator"
                            : "agreement ended"}
                      </small>
                    ) : null}
                  </td>
                  <td>
                    {row.creditsUsed < 0 ? (
                      <>
                        <span title={`${Math.abs(row.creditsUsed).toLocaleString()} unused credits carried forward from a plan upgrade`}>
                          +{Math.abs(row.creditsUsed).toLocaleString(undefined, { maximumFractionDigits: 3 })} carried over
                        </span>
                        <small className="ticket-meta">
                          {row.creditLimit ? `${row.creditLimit.toLocaleString()} plan allowance` : "No plan allowance"}
                        </small>
                      </>
                    ) : (
                      <>
                        {row.creditsUsed.toLocaleString(undefined, { maximumFractionDigits: 3 })}
                        {row.creditLimit ? ` / ${row.creditLimit.toLocaleString()}` : ""}
                        <small className="ticket-meta">used / allowance</small>
                        {row.carriedForwardCredits > 0 ? (
                          <small className="ticket-meta">
                            +{row.carriedForwardCredits.toLocaleString(undefined, { maximumFractionDigits: 3 })} carried forward
                          </small>
                        ) : null}
                      </>
                    )}
                  </td>
                  <td>
                    <div className="admin-filters">
                      {status === "canceled" ? (
                        <span className="ticket-meta">Cancelled — see customer records</span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn--outline btn--sm btn--danger"
                          onClick={() => openCancelModal(row)}
                          disabled={busy === row.userId}
                        >
                          Cancel
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn--outline btn--sm"
                        onClick={() => setExpiryModal(row)}
                        title="Stored status, exact due time and every custom offer term"
                      >
                        Expiry data
                      </button>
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
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="ticket-meta">
          “Active” needs a verified plan payment on record, or a recorded reason for a complimentary/manual activation.
          “Past due” and “Expired” block AI immediately. “Deactivated by operator” stops every paid service, keeps the plan,
          credits and data, and never runs the expiry credit clawback. Cancel-at-period-end and renewal dates are preserved;
          changing a plan does not reset the customer's used or purchased credits.
        </p>

      {statusConfirm ? (
        <StatusChangeModal
          row={statusConfirm.row}
          nextStatus={statusConfirm.nextStatus}
          onApply={() => applyStatusChange(statusConfirm.row, statusConfirm.nextStatus)}
          onCancel={() => setStatusConfirm(null)}
        />
      ) : null}
      {cancelModal && (
        <CancelModal
          row={cancelModal}
          onCancel={handleCancelComplete}
          onClose={closeCancelModal}
        />
      )}
      {expiryModal && (
        <ExpiryModal
          row={expiryModal}
          onClose={() => setExpiryModal(null)}
          onChanged={load}
        />
      )}
      {activationModal && (
        <ActivationModal
          row={activationModal}
          onDone={async (message) => {
            setActivationModal(null);
            setNotice(`${activationModal.customer.name}: ${message}`);
            await load();
          }}
          onClose={() => setActivationModal(null)}
        />
      )}
      </section>
    </div>
  );
}
