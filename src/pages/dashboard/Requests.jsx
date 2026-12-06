import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import SelectField from "../../components/SelectField";

const KIND_OPTIONS = [
  { value: "service", label: "One-off service or project" },
  { value: "subscription", label: "Custom subscription" },
];

const PRODUCT_OPTIONS = ["Website chatbot", "WhatsApp messaging", "Website/chatbot + WhatsApp", "Other"].map(
  (value) => ({ value, label: value })
);

const STATUS_LABELS = {
  pending: "Submitted",
  reviewing: "In review",
  offer_sent: "Offer ready",
  awaiting_customer: "Awaiting payment",
  approved: "Active",
  rejected: "Declined",
  completed: "Completed",
};

const OFFER_LABELS = {
  draft: "Draft",
  sent: "Awaiting your reply",
  accepted: "Accepted — payment due",
  paid: "Active",
  expired: "Expired",
  declined: "Declined",
  revision_requested: "Changes requested",
  withdrawn: "Withdrawn",
};

const when = (value) => (value ? new Date(value).toLocaleDateString("en-GB", { dateStyle: "medium" }) : "—");
const money = (amount, currency = "USD") =>
  `${currency} ${Number(amount || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const statusClass = (status) => `req-status req-status--${String(status || "").replace(/_/g, "-")}`;
const isChatbot = (product) => /chatbot/i.test(product || "");

const empty = {
  kind: "service",
  product: "Website chatbot",
  title: "",
  requirements: "",
  expectedUsage: "",
  budget: "",
  billingPreference: "",
  websites: "",
  whatsappNumbers: "",
  employeeCount: "",
};

export default function Requests({ user }) {
  const [rows, setRows] = useState([]);
  const [activeOffer, setActiveOffer] = useState(null);
  const [form, setForm] = useState({ ...empty, email: user?.email || "" });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState({});

  const load = async () => {
    try {
      const data = await api("/custom-requests");
      setRows(data.requests || []);
      setActiveOffer(data.activeOffer || null);
    } catch (err) {
      setError(err.message);
    }
  };
  useEffect(() => {
    load();
  }, []);

  const field = (key) => ({
    value: form[key],
    onChange: (event) => setForm({ ...form, [key]: event.target.value }),
  });

  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const body = { ...form };
      for (const key of ["websites", "whatsappNumbers", "employeeCount"]) {
        if (body[key] === "" || body[key] == null) delete body[key];
      }
      await api("/custom-requests", { method: "POST", body });
      setNotice("Request submitted. Our team reviews it and sends you a written offer — nothing is charged yet.");
      setForm({ ...empty, email: user?.email || "" });
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const respond = async (request, offer, action) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api(`/custom-requests/${request.id}/offers/${offer.id}/respond`, {
        method: "POST",
        body: { action, note: note[offer.id] || "" },
      });
      setNotice(result.message || "Saved.");
      setNote({ ...note, [offer.id]: "" });
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dash-stack">
      <section className="req-hero">
        <div className="req-hero__body">
          <span className="req-eyebrow">Custom requests</span>
          <h2>Build the plan that fits your business</h2>
          <p>
            Need more employees, several websites, higher AI credits or WhatsApp messaging? Describe it once and our
            team replies with a written offer. You are only charged after you accept an offer and its invoice is
            verified.
          </p>
        </div>
        <ol className="req-steps">
          <li className="req-step">
            <span>1</span>
            <div>
              <strong>Tell us what you need</strong>
              <p>Products, team size and budget — all in one form.</p>
            </div>
          </li>
          <li className="req-step">
            <span>2</span>
            <div>
              <strong>Receive a written offer</strong>
              <p>Fixed price, credits and seat allowance.</p>
            </div>
          </li>
          <li className="req-step">
            <span>3</span>
            <div>
              <strong>Accept and activate</strong>
              <p>Your allowances apply once the payment is verified.</p>
            </div>
          </li>
        </ol>
      </section>

      {error ? <div className="form-alert form-alert--error">{error}</div> : null}
      {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}

      <section className="panel req-panel">
        <div className="panel-head">
          <h2>New request</h2>
          <p>Everything here is used to prepare an accurate offer. You can request a change before accepting.</p>
        </div>

        <form className="req-form" onSubmit={submit}>
          <fieldset className="req-fieldset">
            <legend>What you need</legend>
            <div className="form-grid">
              <label>
                Request type
                <SelectField
                  id="request-kind"
                  value={form.kind}
                  onChange={(value) => setForm({ ...form, kind: value })}
                  options={KIND_OPTIONS}
                  ariaLabel="Request type"
                />
              </label>
              <label>
                Product
                <SelectField
                  id="request-product"
                  value={form.product}
                  onChange={(value) => setForm({ ...form, product: value })}
                  options={PRODUCT_OPTIONS}
                  ariaLabel="Product"
                />
              </label>
              <label className="form-grid__full">
                Title
                <input
                  required
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                  placeholder="e.g. Website chatbot for 12 support staff"
                />
                <span className="req-hint">A short summary our team sees first.</span>
              </label>
              <label className="form-grid__full">
                Contact email
                <input required type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
                <span className="req-hint">The offer and invoice notices go to this address.</span>
              </label>
            </div>
          </fieldset>

          <fieldset className="req-fieldset">
            <legend>Your team and setup</legend>
            <div className="form-grid">
              <label className={isChatbot(form.product) ? "req-field req-field--key" : "req-field"}>
                Employees / support staff
                {isChatbot(form.product) ? <span className="req-required">Required</span> : null}
                <input
                  type="number"
                  min="1"
                  max="10000"
                  step="1"
                  inputMode="numeric"
                  required={isChatbot(form.product)}
                  placeholder="e.g. 12"
                  {...field("employeeCount")}
                />
                <span className="req-hint">
                  How many of your employees will use the chatbot or take over conversations? This becomes the agreed
                  support-staff seat allowance on your offer.
                </span>
              </label>
              <label>
                Websites
                <input type="number" min="0" inputMode="numeric" placeholder="e.g. 2" {...field("websites")} />
                <span className="req-hint">Leave empty if you are not sure yet.</span>
              </label>
              <label>
                WhatsApp numbers
                <input type="number" min="0" inputMode="numeric" placeholder="e.g. 1" {...field("whatsappNumbers")} />
              </label>
              <label>
                Expected monthly usage
                <input placeholder="Conversations, replies, credits…" {...field("expectedUsage")} />
              </label>
            </div>
          </fieldset>

          <fieldset className="req-fieldset">
            <legend>Budget and billing</legend>
            <div className="form-grid">
              <label>
                Budget (optional)
                <input placeholder="e.g. $100/month" {...field("budget")} />
              </label>
              <label>
                Billing preference (optional)
                <input placeholder="Monthly, annual, one-off" {...field("billingPreference")} />
              </label>
            </div>
          </fieldset>

          <fieldset className="req-fieldset">
            <legend>Requirements</legend>
            <label className="form-grid__full">
              What should the solution do?
              <textarea
                required
                minLength={20}
                rows={5}
                placeholder="Tell us exactly what you need, what you have today and any deadlines."
                {...field("requirements")}
              />
              <span className="req-hint">At least 20 characters. The more detail, the more accurate the offer.</span>
            </label>
          </fieldset>

          <div className="req-form__actions">
            <button className="btn btn--primary" disabled={busy}>
              {busy ? "Submitting…" : "Submit request"}
            </button>
            <span className="req-hint">No payment is taken when you submit.</span>
          </div>
        </form>
      </section>

      {activeOffer ? (
        <section className="panel req-panel req-agreement">
          <div className="panel-head panel-head--row">
            <div>
              <span className="req-eyebrow">Your custom agreement</span>
              <h2>{activeOffer.name}</h2>
              <p>{activeOffer.description || "Custom plan by agreement"}</p>
            </div>
            <span
              className={`req-status ${
                activeOffer.status === "expired" ? "req-status--expired" : "req-status--approved"
              }`}
            >
              {activeOffer.status === "expired" ? "Expired" : "Active"}
            </span>
          </div>
          <dl className="req-facts">
            <div>
              <dt>Agreed price</dt>
              <dd>
                {money(activeOffer.price, activeOffer.currency)}
                <span className="req-fact-sub">
                  {activeOffer.billingPeriod === "one-off" ? "one-off" : `per ${activeOffer.billingPeriod}`}
                </span>
              </dd>
            </div>
            <div>
              <dt>Employees / seats</dt>
              <dd className="req-fact--key">{activeOffer.staffLimit == null ? "By agreement" : activeOffer.staffLimit}</dd>
            </div>
            <div>
              <dt>Credit allowance</dt>
              <dd>
                {activeOffer.creditAllowance == null
                  ? "Custom"
                  : Number(activeOffer.creditAllowance).toLocaleString("en-GB")}
              </dd>
            </div>
            <div>
              <dt>Credits remaining</dt>
              <dd>{activeOffer.creditsRemaining == null ? "—" : Number(activeOffer.creditsRemaining).toLocaleString("en-GB")}</dd>
            </div>
            <div>
              <dt>Activated</dt>
              <dd>{when(activeOffer.activatedAt)}</dd>
            </div>
            <div>
              <dt>{activeOffer.billingPeriod === "one-off" ? "Engagement" : "Renews / expires"}</dt>
              <dd>{activeOffer.expiresAt ? when(activeOffer.expiresAt) : "One-off"}</dd>
            </div>
            <div>
              <dt>AI agents</dt>
              <dd>{activeOffer.assistantLimit ?? "—"}</dd>
            </div>
            <div>
              <dt>Websites</dt>
              <dd>{activeOffer.websiteLimit ?? "—"}</dd>
            </div>
          </dl>
          {activeOffer.benefits?.length ? (
            <ul className="req-benefits">
              {activeOffer.benefits.map((benefit) => (
                <li key={benefit}>{benefit}</li>
              ))}
            </ul>
          ) : null}
          {activeOffer.conditions ? <p className="req-offer__note">Conditions: {activeOffer.conditions}</p> : null}
          {activeOffer.zeroCost ? <p className="req-offer__note">Zero-cost agreement — approved by SBD, no payment required.</p> : null}
          {activeOffer.status === "expired" ? (
            <p className="req-offer__note">
              This engagement ended{activeOffer.expiresAt ? ` on ${when(activeOffer.expiresAt)}` : ""}. Its AI
              agents, employee seats and granted credits are no longer active.
            </p>
          ) : null}
        </section>
      ) : null}

      <section className="panel req-panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Your requests</h2>
            <p>Offers, decisions and the allowances that are active on your account.</p>
          </div>
          <span className="req-count">{rows.length}</span>
        </div>

        {rows.length === 0 ? (
          <div className="empty">No requests yet. Submit one above and our team will reply with an offer.</div>
        ) : (
          <div className="req-list">
            {rows.map((request) => (
              <article key={request.id} className="req-card">
                <header className="req-card__head">
                  <div>
                    <h3>{request.title}</h3>
                    <p className="req-meta">
                      <span>{request.kind === "subscription" ? "Custom subscription" : "Service"}</span>
                      <span>{request.product || "General"}</span>
                      <span>Submitted {when(request.createdAt)}</span>
                    </p>
                  </div>
                  <span className={statusClass(request.status)}>{STATUS_LABELS[request.status] || request.status}</span>
                </header>

                <div className="req-chips">
                  {request.employeeCount ? (
                    <span className="req-chip req-chip--strong">
                      {request.employeeCount} employee{request.employeeCount === 1 ? "" : "s"}
                    </span>
                  ) : null}
                  {request.websites ? <span className="req-chip">{request.websites} website(s)</span> : null}
                  {request.whatsappNumbers ? <span className="req-chip">{request.whatsappNumbers} WhatsApp number(s)</span> : null}
                  {request.budget ? <span className="req-chip">Budget {request.budget}</span> : null}
                  {request.billingPreference ? <span className="req-chip">{request.billingPreference}</span> : null}
                </div>

                <p className="req-requirements">{request.requirements}</p>

                {request.offers.length === 0 ? (
                  <p className="req-pending">No offer yet — our team is reviewing your request.</p>
                ) : (
                  request.offers.map((offer) => (
                    <div key={offer.id} className={`req-offer req-offer--${offer.status}`}>
                      <div className="req-offer__head">
                        <div>
                          <h4>{offer.name}</h4>
                          <p className="req-meta">
                            <span>
                              {offer.billingPeriod === "one-off"
                                ? "One-off engagement"
                                : `Billed ${offer.billingPeriod === "annual" ? "yearly" : "monthly"}`}
                            </span>
                            <span>Offer valid until {when(offer.expiresAt)}</span>
                          </p>
                        </div>
                        <div className="req-price">
                          {money(offer.price, offer.currency)}
                          <span>{offer.billingPeriod === "one-off" ? "one-off" : `per ${offer.billingPeriod}`}</span>
                        </div>
                        <span className={statusClass(offer.status)}>{OFFER_LABELS[offer.status] || offer.status}</span>
                      </div>

                      {offer.description ? <p className="req-offer__desc">{offer.description}</p> : null}

                      <dl className="req-facts">
                        <div>
                          <dt>Employees / seats</dt>
                          <dd>{offer.staffAllowance == null ? "By agreement" : offer.staffAllowance}</dd>
                        </div>
                        <div>
                          <dt>SBD AI credits</dt>
                          <dd>{offer.credits == null ? "—" : Number(offer.credits).toLocaleString("en-GB")}</dd>
                        </div>
                        <div>
                          <dt>AI agents</dt>
                          <dd>{offer.assistantLimit ?? offer.websiteLimit ?? "—"}</dd>
                        </div>
                        <div>
                          <dt>Websites</dt>
                          <dd>{offer.websiteLimit ?? "—"}</dd>
                        </div>
                        <div>
                          <dt>Website visitors</dt>
                          <dd>{offer.customerLimit == null ? "Unlimited" : Number(offer.customerLimit).toLocaleString("en-GB")}</dd>
                        </div>
                      </dl>

                      {offer.includedFeatures ? (
                        <div className="req-offer__block">
                          <span>Included</span>
                          <p>{offer.includedFeatures}</p>
                        </div>
                      ) : null}
                      {offer.conditions ? (
                        <div className="req-offer__block">
                          <span>Conditions</span>
                          <p>{offer.conditions}</p>
                        </div>
                      ) : null}

                      {offer.zeroCost ? (
                        <p className="req-offer__note">Zero-cost offer — approved by SBD, no payment required.</p>
                      ) : null}
                      {offer.status === "expired" ? (
                        <p className="req-offer__note">
                                                    This engagement ended{" "}
                          {offer.endedAt || offer.expiresAt ? `on ${when(offer.endedAt || offer.expiresAt)}` : ""}
                          — its employee seats, AI agents, websites and granted AI credits are no longer active.
                        </p>
                      ) : null}
                      {offer.status === "accepted" ? (
                        <p className="req-offer__note">
                          Accepted — pay invoice <strong>SBD-CR-{offer.id.slice(0, 8).toUpperCase()}</strong> from your
                          Subscription page. Your allowances activate as soon as the payment is verified.
                        </p>
                      ) : null}
                      {offer.revisionNote ? <p className="req-offer__note">Your note: {offer.revisionNote}</p> : null}

                      {offer.status === "sent" ? (
                        <div className="req-offer__actions">
                          <textarea
                            rows={2}
                            placeholder="Optional note for the team (required if you request changes)"
                            value={note[offer.id] || ""}
                            onChange={(e) => setNote({ ...note, [offer.id]: e.target.value })}
                          />
                          <div className="panel-actions">
                            <button
                              className="btn btn--primary btn--sm"
                              disabled={busy}
                              onClick={() => respond(request, offer, "accept")}
                            >
                              Accept offer
                            </button>
                            <button
                              className="btn btn--ghost btn--sm"
                              disabled={busy}
                              onClick={() => respond(request, offer, "revision")}
                            >
                              Request changes
                            </button>
                            <button
                              className="btn btn--ghost btn--sm btn--danger"
                              disabled={busy}
                              onClick={() => respond(request, offer, "decline")}
                            >
                              Decline
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ))
                )}
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
