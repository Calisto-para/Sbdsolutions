import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import SelectField from "../../components/SelectField";

const when = (value) => (value ? new Date(value).toLocaleDateString("en-GB", { dateStyle: "medium" }) : "—");
const money = (amount, currency = "USD") =>
  `${currency} ${Number(amount || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const STATUSES = ["pending", "reviewing", "offer_sent", "awaiting_customer", "approved", "rejected", "completed"];
const STATUS_LABELS = {
  pending: "Submitted",
  reviewing: "In review",
  offer_sent: "Offer sent",
  awaiting_customer: "Awaiting payment",
  approved: "Approved",
  rejected: "Declined",
  completed: "Completed",
};
const OFFER_LABELS = {
  draft: "Draft",
  sent: "Sent",
  accepted: "Accepted",
  paid: "Paid",
  declined: "Declined",
  revision_requested: "Changes requested",
  withdrawn: "Withdrawn",
};
const statusClass = (status) => `req-status req-status--${String(status || "").replace(/_/g, "-")}`;
const day = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
/* The same rule as the server: a future start date is used, a past or today
   start begins at activation. One day means one calendar day. */
const endsOn = (start, days) => {
  const chosen = start ? new Date(`${start}T00:00:00.000Z`) : null;
  const from = chosen && chosen > new Date() ? chosen : new Date();
  return new Date(from.getTime() + Math.max(1, Number(days) || 1) * 86400000).toISOString().slice(0, 10);
};

const blankOffer = {
  name: "",
  description: "",
  price: "",
  currency: "USD",
  billingPeriod: "one-off",
  credits: "",
  customerLimit: "",
  websiteLimit: "",
  assistantLimit: "",
  staffAllowance: "",
  includedFeatures: "",
  conditions: "",
  validUntil: day(14),
  startDate: day(0),
  termDays: 30,
  zeroCost: false,
};

export default function AdminCustomRequests() {
  const [status, setStatus] = useState("");
  const [rows, setRows] = useState([]);
  const [detail, setDetail] = useState(null);
  const [offer, setOffer] = useState(blankOffer);
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async (value = status) => {
    try {
      const data = await api(`/admin/custom-requests?status=${encodeURIComponent(value)}`);
      setRows(data.requests || []);
    } catch (err) {
      setError(err.message);
    }
  };
  useEffect(() => {
    load(); /* eslint-disable-next-line */
  }, [status]);

  const open = async (id) => {
    setError("");
    setNotice("");
    try {
      const data = await api(`/admin/custom-requests/${id}`);
      setDetail(data);
      setNotes(data.request.adminNotes || "");
      setOffer({ ...blankOffer, staffAllowance: data.request.employeeCount ?? "" });
    } catch (err) {
      setError(err.message);
    }
  };

  const saveStatus = async (next) => {
    setBusy(true);
    setError("");
    try {
      await api(`/admin/custom-requests/${detail.request.id}`, { method: "PATCH", body: { status: next, adminNotes: notes } });
      setNotice(`Marked ${next.replace(/_/g, " ")}.`);
      await open(detail.request.id);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const saveNotes = async () => {
    setBusy(true);
    setError("");
    try {
      await api(`/admin/custom-requests/${detail.request.id}`, { method: "PATCH", body: { adminNotes: notes } });
      setNotice("Internal note saved. It is visible to staff only.");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const sendOffer = async (event, send = true) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const body = { ...offer, send };
      for (const key of ["credits", "customerLimit", "websiteLimit", "assistantLimit", "staffAllowance"]) {
        if (body[key] === "" || body[key] == null) delete body[key];
      }
      if (body.billingPeriod !== "one-off") {
        delete body.startDate;
        delete body.termDays;
      }
      await api(`/admin/custom-requests/${detail.request.id}/offers`, { method: "POST", body });
      setNotice(send ? "Offer sent to the customer." : "Draft saved.");
      await open(detail.request.id);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const offerAction = async (row, action) => {
    setBusy(true);
    try {
      await api(`/admin/custom-requests/${detail.request.id}/offers/${row.id}`, { method: "PATCH", body: { action } });
      await open(detail.request.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const pending = rows.filter((row) => ["pending", "reviewing", "offer_sent", "awaiting_customer"].includes(row.status)).length;

  return (
    <div className="dash-stack">
      <section className="req-hero req-hero--admin">
        <div className="req-hero__body">
          <span className="req-eyebrow">Operator workspace</span>
          <h2>Custom requests</h2>
          <p>
            Review what each customer asked for — including how many employees will use the chatbot — then send a
            written offer. The agreed seat allowance is applied to their account automatically when the offer is paid
            or accepted at zero cost.
          </p>
        </div>
        <div className="admin-stats">
          <div className="stat-card">
            <div className="stat-value">{rows.length}</div>
            <div className="stat-label">In this view</div>
          </div>
          <div className="stat-card">
            <div className="stat-value">{pending}</div>
            <div className="stat-label">Needing attention</div>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Request queue</h2>
            <p>Newest activity first. Open a request to read the brief and respond.</p>
          </div>
          <SelectField
            value={status}
            onChange={(value) => setStatus(value)}
            options={STATUSES.map((s) => ({ value: s, label: STATUS_LABELS[s] || s }))}
            placeholder="All statuses"
            ariaLabel="Filter requests"
          />
        </div>
        {error ? <div className="form-alert form-alert--error">{error}</div> : null}
        {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}
        {rows.length === 0 ? (
          <div className="empty">No requests match this filter.</div>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>Request</th>
                  <th>Employees</th>
                  <th>Status</th>
                  <th>Offers</th>
                  <th>Updated</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} className={detail?.request?.id === row.id ? "is-selected" : undefined}>
                    <td>
                      <strong>{row.customer.name}</strong>
                      <span>{row.customer.email}</span>
                    </td>
                    <td>
                      {row.title}
                      <span>
                        {row.kind} · {row.product}
                      </span>
                    </td>
                    <td>{row.employeeCount ?? "—"}</td>
                    <td>
                      <span className={statusClass(row.status)}>{STATUS_LABELS[row.status] || row.status}</span>
                    </td>
                    <td>{row.offerCount}</td>
                    <td>{when(row.updatedAt)}</td>
                    <td>
                      <button className="btn btn--ghost btn--sm" onClick={() => open(row.id)}>
                        Open
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {detail ? (
        <>
          <section className="panel">
            <div className="panel-head panel-head--row">
              <div>
                <h2>{detail.request.title}</h2>
                <p>
                  {detail.request.customer.name} · {detail.request.customer.email} ·{" "}
                  {detail.request.kind === "subscription" ? "Custom subscription" : "Service"} · {detail.request.product || "General"}
                </p>
              </div>
              <span className={statusClass(detail.request.status)}>
                {STATUS_LABELS[detail.request.status] || detail.request.status}
              </span>
            </div>

            <div className="req-detail-grid">
              <div className="req-detail-main">
                <dl className="req-facts">
                  <div>
                    <dt>Employees / support staff</dt>
                    <dd className="req-fact--key">{detail.request.employeeCount ?? "Not stated"}</dd>
                  </div>
                  <div>
                    <dt>Websites</dt>
                    <dd>{detail.request.websites ?? "—"}</dd>
                  </div>
                  <div>
                    <dt>WhatsApp numbers</dt>
                    <dd>{detail.request.whatsappNumbers ?? "—"}</dd>
                  </div>
                  <div>
                    <dt>Budget</dt>
                    <dd>{detail.request.budget || "—"}</dd>
                  </div>
                  <div>
                    <dt>Billing preference</dt>
                    <dd>{detail.request.billingPreference || "—"}</dd>
                  </div>
                  <div>
                    <dt>Expected usage</dt>
                    <dd>{detail.request.expectedUsage || "—"}</dd>
                  </div>
                  <div>
                    <dt>Contact</dt>
                    <dd>{detail.request.contactName || detail.request.customer.name}</dd>
                  </div>
                  <div>
                    <dt>Email</dt>
                    <dd>{detail.request.email || detail.request.customer.email}</dd>
                  </div>
                  <div>
                    <dt>Phone</dt>
                    <dd>{detail.request.phone || "—"}</dd>
                  </div>
                  <div>
                    <dt>Submitted</dt>
                    <dd>{when(detail.request.createdAt)}</dd>
                  </div>
                </dl>

                <div className="req-requirements-block">
                  <span className="req-eyebrow">The brief</span>
                  <p>{detail.request.requirements}</p>
                </div>
              </div>

              <aside className="req-detail-side">
                <div className="req-note">
                  <div className="req-note__head">
                    <strong>Internal notes</strong>
                    <span>Staff only — never shown to the customer</span>
                  </div>
                  <textarea
                    rows={6}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Account history, pricing rationale, who approved what…"
                  />
                  <button className="btn btn--ghost btn--sm" type="button" disabled={busy} onClick={saveNotes}>
                    Save internal note
                  </button>
                </div>

                <div className="req-status-actions">
                  <span>Move request to</span>
                  <div className="panel-actions">
                    {STATUSES.filter((s) => s !== detail.request.status).map((s) => (
                      <button key={s} className="btn btn--ghost btn--sm" disabled={busy} onClick={() => saveStatus(s)}>
                        {STATUS_LABELS[s] || s}
                      </button>
                    ))}
                  </div>
                </div>
              </aside>
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>Offers</h2>
              <p>Each offer snapshots the agreed price, credits and employee allowance for this customer.</p>
            </div>
            {detail.offers.length === 0 ? (
              <div className="empty">No offer yet — create one below.</div>
            ) : (
              <div className="req-list">
                {detail.offers.map((row) => (
                  <article key={row.id} className={`req-offer req-offer--${row.status}`}>
                    <div className="req-offer__head">
                      <div>
                        <h4>{row.name}</h4>
                        <p className="req-meta">
                          <span>{row.billingPeriod === "one-off" ? "One-off" : `Billed ${row.billingPeriod}`}</span>
                          <span>Offer valid until {when(row.expiresAt)}</span>
                          {row.billingPeriod === "one-off" && row.termDays ? (
                            <span>
                              {row.startsOn ? `Starts ${when(row.startsOn)} · ` : ""}
                              {row.termDays} day(s) · ends {when(row.termEndsAt || endsOn(row.startsOn, row.termDays))}
                            </span>
                          ) : null}
                          {row.zeroCost ? <span>Zero-cost</span> : null}
                        </p>
                      </div>
                      <div className="req-price">
                        {money(row.price, row.currency)}
                        <span>{row.billingPeriod === "one-off" ? "one-off" : `per ${row.billingPeriod}`}</span>
                      </div>
                      <span className={statusClass(row.status)}>{OFFER_LABELS[row.status] || row.status}</span>
                    </div>
                    {row.description ? <p className="req-offer__desc">{row.description}</p> : null}
                    <dl className="req-facts">
                      <div>
                        <dt>Employees / seats</dt>
                        <dd className="req-fact--key">{row.staffAllowance == null ? "By agreement" : row.staffAllowance}</dd>
                      </div>
                      <div>
                        <dt>Credits</dt>
                        <dd>{row.credits == null ? "—" : Number(row.credits).toLocaleString("en-GB")}</dd>
                      </div>
                      <div>
                        <dt>AI agents</dt>
                        <dd>{row.assistantLimit ?? row.websiteLimit ?? "—"}</dd>
                      </div>
                      <div>
                        <dt>Websites</dt>
                        <dd>{row.websiteLimit ?? "—"}</dd>
                      </div>
                      <div>
                        <dt>Visitors</dt>
                        <dd>{row.customerLimit == null ? "Unlimited" : row.customerLimit}</dd>
                      </div>
                    </dl>
                    {row.includedFeatures ? (
                      <div className="req-offer__block">
                        <span>Included</span>
                        <p>{row.includedFeatures}</p>
                      </div>
                    ) : null}
                    {row.conditions ? (
                      <div className="req-offer__block">
                        <span>Conditions</span>
                        <p>{row.conditions}</p>
                      </div>
                    ) : null}
                    {row.revisionNote ? <p className="req-offer__note">Customer note: {row.revisionNote}</p> : null}
                    {["draft", "sent", "revision_requested", "declined", "withdrawn"].includes(row.status) ? (
                      <div className="panel-actions">
                        {row.status !== "sent" ? (
                          <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => offerAction(row, "send")}>
                            Send
                          </button>
                        ) : null}
                        {row.status === "sent" ? (
                          <button
                            className="btn btn--ghost btn--sm btn--danger"
                            disabled={busy}
                            onClick={() => offerAction(row, "withdraw")}
                          >
                            Withdraw
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>New offer</h2>
              <p>
                Employee allowance defaults to what the customer asked for
                {detail.request.employeeCount ? ` (${detail.request.employeeCount})` : ""}. Change it only if the
                agreement differs — the customer sees it before accepting.
              </p>
            </div>
            <form className="form-grid" onSubmit={(e) => sendOffer(e, true)}>
              <label className="form-grid__full">
                Offer name
                <input required value={offer.name} onChange={(e) => setOffer({ ...offer, name: e.target.value })} placeholder="e.g. Support Team Plan" />
              </label>
              <label>
                Price
                <input
                  required
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={offer.price}
                  onChange={(e) => setOffer({ ...offer, price: e.target.value })}
                />
              </label>
              <label>
                Currency
                <SelectField
                  value={offer.currency}
                  onChange={(value) => setOffer({ ...offer, currency: value })}
                  options={[
                    { value: "USD", label: "USD" },
                    { value: "NGN", label: "NGN" },
                  ]}
                  placeholder="Currency"
                />
              </label>
              <label>
                Billing
                <SelectField
                  value={offer.billingPeriod}
                  onChange={(value) => setOffer({ ...offer, billingPeriod: value })}
                  options={[
                    { value: "one-off", label: "One-off" },
                    { value: "monthly", label: "Monthly" },
                    { value: "annual", label: "Annual" },
                  ]}
                  placeholder="Billing"
                />
              </label>
              <label className="req-field req-field--key">
                Employees / support staff
                <input
                  type="number"
                  min="0"
                  inputMode="numeric"
                  value={offer.staffAllowance}
                  onChange={(e) => setOffer({ ...offer, staffAllowance: e.target.value })}
                />
                <span className="req-hint">Becomes the seat allowance on the customer's account after payment.</span>
              </label>
              <label>
                Credits
                <input type="number" min="0" value={offer.credits} onChange={(e) => setOffer({ ...offer, credits: e.target.value })} />
              </label>
              <label>
                AI agents
                <input
                  type="number"
                  min="0"
                  value={offer.assistantLimit}
                  onChange={(e) => setOffer({ ...offer, assistantLimit: e.target.value })}
                />
              </label>
              <label>
                Websites
                <input
                  type="number"
                  min="0"
                  value={offer.websiteLimit}
                  onChange={(e) => setOffer({ ...offer, websiteLimit: e.target.value })}
                />
              </label>
              <label>
                Website visitors
                <input
                  type="number"
                  min="0"
                  value={offer.customerLimit}
                  onChange={(e) => setOffer({ ...offer, customerLimit: e.target.value })}
                />
                <span className="req-hint">Leave empty for unlimited.</span>
              </label>
              <label>
                Offer valid until
                <input
                  type="date"
                  min={day(0)}
                  value={offer.validUntil}
                  onChange={(e) => setOffer({ ...offer, validUntil: e.target.value })}
                />
                <span className="req-hint">The last day the customer can accept. It does not shorten the engagement.</span>
              </label>
              {offer.billingPeriod === "one-off" ? (
                <>
                  <label>
                    Engagement starts
                    <input
                      type="date"
                      value={offer.startDate}
                      onChange={(e) => setOffer({ ...offer, startDate: e.target.value })}
                    />
                  </label>
                  <label>
                    Engagement length (days)
                    <input
                      type="number"
                      min="1"
                      max="3650"
                      value={offer.termDays}
                      onChange={(e) => setOffer({ ...offer, termDays: e.target.value })}
                    />
                    <span className="req-hint">Use 1 for a one-day engagement.</span>
                  </label>
                  <p className="req-hint form-grid__full">
                    The paid agreement ends on <strong>{endsOn(offer.startDate, offer.termDays)}</strong>.
                    {' '}Today or a past start begins at payment; a future start runs from the chosen date.
                  </p>
                </>
              ) : null}
              <label className="form-grid__full">
                Description
                <textarea rows={2} value={offer.description} onChange={(e) => setOffer({ ...offer, description: e.target.value })} />
              </label>
              <label className="form-grid__full">
                Included features
                <input
                  value={offer.includedFeatures}
                  onChange={(e) => setOffer({ ...offer, includedFeatures: e.target.value })}
                  placeholder="Separate features with commas"
                />
              </label>
              <label className="form-grid__full">
                Conditions
                <textarea rows={2} value={offer.conditions} onChange={(e) => setOffer({ ...offer, conditions: e.target.value })} />
              </label>
              <label className="form-grid__full admin-check">
                <input
                  type="checkbox"
                  checked={offer.zeroCost}
                  onChange={(e) => setOffer({ ...offer, zeroCost: e.target.checked, price: e.target.checked ? "0" : offer.price })}
                />
                Zero-cost offer (activates allowances on acceptance without payment)
              </label>
              <div className="panel-actions form-grid__full">
                <button className="btn btn--primary" disabled={busy}>
                  Send offer
                </button>
                <button type="button" className="btn btn--ghost" disabled={busy} onClick={(e) => sendOffer(e, false)}>
                  Save draft
                </button>
              </div>
            </form>
          </section>
        </>
      ) : null}
    </div>
  );
}
