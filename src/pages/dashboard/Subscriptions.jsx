import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../lib/api";
import {
  COUNTRIES,
  countryFromTimezone,
  findCountry,
  formatMoney,
} from "../../../shared/currencies";

const money = (amount, currency) => `${currency} ${Number(amount || 0).toFixed(2)}`;

const detectedCountry = () => {
  try {
    return countryFromTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return "US";
  }
};

const WHATSAPP =
  "https://wa.me/2349063924288?text=" +
  encodeURIComponent("Hello SBD Solutions, I would like to set up the Enterprise plan.");

const dateFormat = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric" });

/* A custom offer creates its own invoice, not a plan checkout. The customer
   must see the bank details for that invoice and submit the transfer
   reference, otherwise the accepted agreement can never be paid or verified. */
function CustomInvoicePayment({ payment, bank, onDone }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event) => {
    event.preventDefault();
    if (note.trim().length < 3) {
      setError("Enter the transfer reference.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await api(`/subscriptions/payments/${payment.id}/submit`, {
        method: "POST",
        body: { note: note.trim() },
      });
      setNote("");
      onDone(next.message);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (!bank) {
    return (
      <p className="panel-note">
        Message the SBD team on WhatsApp (+234 906 392 4288) for the payment details on this invoice.
      </p>
    );
  }

  return (
    <div className="checkout-bank" style={{ marginTop: 12 }}>
      <dl className="admin-facts">
        {bank.name ? <div><dt>Bank</dt><dd>{bank.name}</dd></div> : null}
        <div><dt>Account name</dt><dd>{bank.accountName}</dd></div>
        <div><dt>Account number</dt><dd>{bank.accountNumber}</dd></div>
        <div>
          <dt>Amount</dt>
          <dd>{formatMoney(payment.localAmount ?? payment.amount, payment.paymentCurrency || payment.currency)}</dd>
        </div>
        <div><dt>Reference</dt><dd>{payment.reference}</dd></div>
      </dl>
      {bank.instructions ? <p className="panel-note">{bank.instructions}</p> : null}
      <form className="dash-form" onSubmit={submit}>
        <div className="field field--full">
          <label htmlFor={`customRef-${payment.id}`}>Transfer reference / teller number</label>
          <input
            id={`customRef-${payment.id}`}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="e.g. the reference on your transfer receipt"
            maxLength={300}
            required
          />
        </div>
        {error ? <div className="form-alert form-alert--error">{error}</div> : null}
        <button className="btn btn--primary btn--sm" type="submit" disabled={busy}>
          {busy ? "Submitting…" : "I have paid — submit reference"}
        </button>
      </form>
    </div>
  );
}

export default function Subscriptions() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [checkout, setCheckout] = useState(null);
  const [reference, setReference] = useState("");
  const [country, setCountry] = useState(detectedCountry);

  const load = () =>
    api("/subscriptions")
      .then(setData)
      .catch((err) => setError(err.message));

  useEffect(() => {
    load();
  }, []);

  const pending = useMemo(
    () => (data?.payments || []).filter((payment) => payment.status === "pending"),
    [data]
  );

  async function verify(paymentId, quiet = false) {
    setBusy(`verify-${paymentId}`);
    if (!quiet) {
      setError("");
      setNotice("");
    }
    try {
      const next = await api(`/subscriptions/payments/${paymentId}/verify`, { method: "POST" });
      await load();
      setNotice(next.message);
      setCheckout(null);
    } catch (err) {
      if (!quiet) setError(err.message);
    } finally {
      setBusy("");
    }
  }

  /* Returning from the payment page: confirm the payment straight away, once,
     and drop the provider's parameters from the address bar. */
  const returnedPayment = useRef("");
  useEffect(() => {
    if (!data) return;
    const params = new URLSearchParams(window.location.search);
    const id = params.get("payment");
    if (!id || returnedPayment.current === id) return;
    returnedPayment.current = id;
    for (const key of ["payment", "status", "tx_ref", "transaction_id"]) params.delete(key);
    const query = params.toString();
    window.history.replaceState(
      {},
      "",
      `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`
    );
    verify(id);
  }, [data?.planId]);

  async function change(planId, nextCountry = country) {
    setBusy(planId);
    setError("");
    setNotice("");
    try {
      const next = await api("/subscriptions", { method: "POST", body: { planId, country: nextCountry } });
      setCheckout(next);
      setReference("");
      setNotice(next.message);
      await load();
      /* Go straight to the provider's checkout — choosing a plan is the intent
         to pay, not just to create a record. */
      if (next.authorizationUrl) {
        window.location.assign(next.authorizationUrl);
        return;
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function submitReference(event) {
    event.preventDefault();
    if (!checkout?.payment) return;
    setBusy("submit");
    setError("");
    try {
      const next = await api(`/subscriptions/payments/${checkout.payment.id}/submit`, {
        method: "POST",
        body: { note: reference.trim() },
      });
      setNotice(next.message);
      setReference("");
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  /* Two distinct cancellations, because they have different effects:
       end_of_period - no renewal, AI keeps working until the paid date
       immediately   - AI stops now
     The server enforces both; this only lets the customer choose. */
  async function cancel(mode) {
    const when =
      mode === "immediately"
        ? `Stop your subscription now? AI replies stop immediately and the next renewal is cancelled. Your account, AI configuration, knowledge base, conversations and billing records are preserved, and you can reactivate at any time.`
        : `Cancel at the end of your paid period? You keep AI access until ${data?.currentPeriodEnd ? new Date(data.currentPeriodEnd).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "your paid period ends"}, and no further renewal is charged. Your account, AI configuration, conversations and billing records are preserved.`;
    if (!window.confirm(when)) return;
    setBusy(mode === "immediately" ? "cancel-now" : "cancel");
    setError("");
    setNotice("");
    try {
      const next = await api("/subscriptions/cancel", {
        method: "POST",
        body: { mode },
      });
      setNotice(next.message);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function reactivate(service) {
    setBusy(`reactivate-${service}`);
    setError("");
    setNotice("");
    try {
      const next = await api("/subscriptions/reactivate", {
        method: "POST",
        body: { service },
      });
      setNotice(next.message);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  if (error && !data) return <div className="form-alert form-alert--error">{error}</div>;
  if (!data) return <div className="dash-loading">Loading your plan…</div>;

  const checkoutInfo = checkout?.checkout;
  const selectedCountry = findCountry(checkoutInfo?.country || country) || findCountry("US");

  const assistantPercent = Math.min(
    100,
    Math.round((data.usage.assistants / Math.max(1, data.usage.assistantLimit)) * 100)
  );
  const creditLimit = data.usage.creditLimit;
  const creditsUsed = data.usage.creditsUsed;
  /* A negative creditsUsed is unused plan credit carried forward from an
     upgrade, not a debt: it means the customer has more available, so the bar
     starts at zero instead of showing a negative percentage. */
  const creditPercent = creditLimit && creditLimit > 0
    ? Math.max(0, Math.min(100, Math.round((creditsUsed / creditLimit) * 100)))
    : 0;
  const bank = data.paymentConfig?.bank;
  const online = data.paymentConfig?.online;
  const cancelledServices = data.blockedServices || [];
  const serviceCancelled = cancelledServices.length > 0;
  /* A scheduled cancellation still has access; an immediate one does not. */
  const scheduled = Boolean(data.active && data.cancelAtPeriodEnd && !serviceCancelled);
  /* The paid period has ended and no renewal has been paid for. The server
     reports the same state as `status: "expired"`. */
  const periodEnded = data.currentPeriodEnd
    ? new Date(data.currentPeriodEnd).getTime() <= Date.now()
    : false;
  const expired = !data.active && (data.status === "expired" || periodEnded);

  return (
    <div className="dash-stack">
      {error ? <div className="form-alert form-alert--error">{error}</div> : null}
      {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}

      {!data.active ? (
        <div className="form-alert form-alert--error">
          {expired ? (
            <>
              Your plan expired on{" "}
              {new Date(data.currentPeriodEnd).toLocaleDateString("en-GB", {
                day: "2-digit",
                month: "short",
                year: "numeric",
              })}
              . Your AI agents, conversations and knowledge base are kept, but no plan allowance or AI access is
              active. Choose a plan below and complete payment to renew.
            </>
          ) : (
            <>
              Your plan is not active yet. Choose a plan below, pay the invoice, and it activates as soon as the payment
              is verified.
            </>
          )}
        </div>
      ) : null}

      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Your plan</h2>
            <p>
              {data.plan?.name} ·{" "}
              {data.plan?.custom
                ? data.plan?.billingNote || "Custom billing"
                : `${money(data.plan?.price, data.plan?.currency)} per month`}
              {serviceCancelled
                ? " · cancelled"
                : scheduled
                  ? " · cancellation scheduled"
                  : expired
                    ? " · expired"
                    : data.status === "canceled"
                      ? " · cancelled"
                      : ""}
            </p>
          </div>
          <span className={`admin-pill${data.active ? "" : " admin-pill--muted"}`}>
            {serviceCancelled
              ? "Cancelled"
              : data.active
                ? scheduled
                  ? "Cancel scheduled"
                  : "Active"
                : expired
                  ? "Expired"
                  : "Not active"}
          </span>
        </div>

        {scheduled ? (
          <div className="form-alert form-alert--info">
            <strong>Cancellation scheduled</strong>
            <p style={{ margin: "8px 0 0", fontSize: "14px" }}>
              Your AI access continues until{" "}
              {new Date(data.currentPeriodEnd).toLocaleDateString("en-GB", {
                day: "2-digit",
                month: "short",
                year: "numeric",
              })}{" "}
              and then stops automatically. No further renewal will be charged. Your AI configuration, knowledge base,
              conversations, credits and billing history are kept.
            </p>
          </div>
        ) : null}

        {serviceCancelled ? (
          <div className="form-alert form-alert--warning" style={{background:"#fffbeb",border:"1px solid #fcd34d",borderRadius:"8px",padding:"12px 16px",marginBottom:"16px"}}>
            <strong>AI services cancelled</strong>
            <p style={{margin:"8px 0 0",fontSize:"14px",color:"#92400e"}}>
              {data.blockedServices.map((s) =>
                s === "website_ai"
                  ? "Website AI Assistant"
                  : s === "whatsapp_ai"
                    ? "WhatsApp AI Automation"
                    : s
              ).join(", ")}
              {data.blockedServices.length > 1 ? " have been" : " has been"} cancelled. Your account, AI configuration, conversations and billing records are preserved.
            </p>
            <div style={{marginTop:"12px",display:"flex",gap:"8px",flexWrap:"wrap"}}>
              {data.blockedServices.includes("website_ai") && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={busy === "reactivate-website_ai"}
                  onClick={() => reactivate("website_ai")}
                >
                  {busy === "reactivate-website_ai" ? "Reactivating…" : "Reactivate Website AI"}
                </button>
              )}
              {data.blockedServices.includes("whatsapp_ai") && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={busy === "reactivate-whatsapp_ai"}
                  onClick={() => reactivate("whatsapp_ai")}
                >
                  {busy === "reactivate-whatsapp_ai" ? "Reactivating…" : "Reactivate WhatsApp AI"}
                </button>
              )}
            </div>
          </div>
        ) : null}

        <div className="usage-grid">
          <div className="usage-item">
            <div className="usage-head">
              <span>Purchased credits remaining</span>
              <strong>{Number(data.usage.purchasedCreditsRemaining || 0).toLocaleString("en-GB")}</strong>
            </div>
            <div className="usage-head">
              <span>Monthly credits remaining</span>
              <strong>
                {data.usage.monthlyCreditsRemaining == null
                  ? "Custom"
                  : Number(data.usage.monthlyCreditsRemaining).toLocaleString("en-GB")}
              </strong>
            </div>
          </div>
          <div className="usage-item">
            <div className="usage-head">
              <span>AI agents</span>
              <strong>{data.usage.assistants} / {data.usage.assistantLimit}</strong>
            </div>
            <div className="usage-bar"><span style={{ width: `${assistantPercent}%` }} /></div>
          </div>
          <div className="usage-item">
            <div className="usage-head">
              <span>SBD AI credits this month</span>
              <strong>
                {data.usage.creditLimit == null
                  ? "Custom"
                  : creditsUsed < 0
                    ? `${Math.abs(creditsUsed).toLocaleString("en-GB", { maximumFractionDigits: 3 })} carried forward + ${data.usage.creditLimit.toLocaleString("en-GB")} allowance`
                    : `${creditsUsed.toLocaleString("en-GB")} / ${data.usage.creditLimit.toLocaleString("en-GB")}`}
              </strong>
            </div>
            <div className="usage-bar">
              <span style={{ width: `${creditPercent}%` }} />
            </div>
          </div>
          <div className="usage-item">
            <div className="usage-head">
              <span>Support staff</span>
              <strong>
                {data.usage.staffLimit == null
                  ? data.plan?.custom
                    ? "Custom"
                    : "Not included"
                  : `${data.usage.staffUsed ?? 0} / ${data.usage.staffLimit}`}
              </strong>
            </div>
            <div className="usage-head">
              <span>Your own account is not a seat</span>
              <strong>Owner</strong>
            </div>
          </div>
          <div className="usage-item">
            <div className="usage-head">
              <span>Conversations this month</span>
              <strong>{data.usage.conversations}</strong>
            </div>
            <div className="usage-head">
              <span>Leads collected</span>
              <strong>{data.usage.leads}</strong>
            </div>
          </div>
        </div>

        {data.active ? (
          <p className="panel-note">
            Renews on {dateFormat.format(new Date(data.currentPeriodEnd))}.
            {data.autoRenew ? " Automatic renewal is on." : " Automatic renewal is off."} Plans are billed by the SBD
            team; every payment is recorded below. Website visitors are unlimited — SBD AI credits control usage.
            Unused plan credits end with the plan. Purchased credits stay.
          </p>
        ) : null}
      </section>

      {checkout?.payment ? (
        <section className="panel checkout">
          <div className="panel-head">
            <h2>Pay for the {checkout.payment.planId} plan</h2>
            <p>
              Invoice <strong>{checkout.payment.reference}</strong>
            </p>
          </div>

          {checkoutInfo ? (
            <div className="checkout-summary">
              <div className="field">
                <label htmlFor="checkoutCountry">Country you are paying from</label>
                <select
                  id="checkoutCountry"
                  value={selectedCountry?.code || "US"}
                  disabled={Boolean(busy)}
                  onChange={(event) => {
                    const next = event.target.value;
                    setCountry(next);
                    if (checkout?.payment) change(checkout.payment.planId, next);
                  }}
                >
                  {COUNTRIES.map((item) => (
                    <option key={item.code} value={item.code}>{item.name}</option>
                  ))}
                </select>
              </div>

              <dl className="admin-facts checkout-facts">
                <div>
                  <dt>Price</dt>
                  <dd>{formatMoney(checkoutInfo.baseAmountUsd, "USD")} per month</dd>
                </div>
                <div>
                  <dt>Payment currency</dt>
                  <dd>{checkoutInfo.paymentCurrency}</dd>
                </div>
                {checkoutInfo.local ? (
                  <div>
                    <dt>Exchange rate</dt>
                    <dd>
                      1 USD = {Number(checkoutInfo.fxRate).toLocaleString("en-US", { maximumFractionDigits: 4 })}{" "}
                      {checkoutInfo.paymentCurrency}
                      <span className="panel-note">
                        {checkoutInfo.fxCapturedAt
                          ? `Rate captured ${new Date(checkoutInfo.fxCapturedAt).toLocaleString()}`
                          : "Live rate"}
                        {checkoutInfo.fxStale ? " — the rate service is using its last saved rate" : ""}
                      </span>
                    </dd>
                  </div>
                ) : (
                  <div>
                    <dt>Local currency</dt>
                    <dd>
                      Card payments for {selectedCountry?.name || "your country"} are charged in USD. Your bank may
                      apply its own conversion.
                    </dd>
                  </div>
                )}
                <div>
                  <dt>Amount to pay</dt>
                  <dd>
                    <strong>{formatMoney(checkoutInfo.localAmount, checkoutInfo.paymentCurrency)}</strong>
                  </dd>
                </div>
              </dl>
              <p className="panel-note">
                This is the exact amount sent to the payment provider. If the rate changes before you pay, open the
                invoice again to see and confirm the new amount.
              </p>
              <p className="panel-note">Unused plan credits end with the plan. Purchased credits stay.</p>
            </div>
          ) : null}

          {checkout.authorizationUrl ? (
            <div className="checkout-online">
              <p>Pay by card, bank transfer or USSD. The payment is confirmed instantly and the plan activates.</p>
              <a className="btn btn--primary btn--sm" href={checkout.authorizationUrl}>
                Pay {formatMoney(
                  checkoutInfo?.localAmount ?? checkout.payment.amount,
                  checkoutInfo?.paymentCurrency || checkout.payment.currency
                )} now
              </a>
              {checkout.payment.status === "pending" ? (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={busy === `verify-${checkout.payment.id}`}
                  onClick={() => verify(checkout.payment.id)}
                >
                  {busy === `verify-${checkout.payment.id}` ? "Checking…" : "I have paid — check now"}
                </button>
              ) : null}
            </div>
          ) : null}

          {checkout.onlineError ? (
            <div className="form-alert form-alert--error">
              The online payment page could not be opened ({checkout.onlineError}).
              {bank ? " Use the bank transfer details below." : " Please try again, or message us on WhatsApp (+234 906 392 4288)."}
            </div>
          ) : null}

          {bank ? (
            <div className="checkout-bank">
              <h3>Or pay by bank transfer</h3>
              <dl className="admin-facts">
                {bank.name ? <div><dt>Bank</dt><dd>{bank.name}</dd></div> : null}
                <div><dt>Account name</dt><dd>{bank.accountName}</dd></div>
                <div><dt>Account number</dt><dd>{bank.accountNumber}</dd></div>
                <div>
                  <dt>Amount</dt>
                  <dd>
                    {formatMoney(
                      checkoutInfo?.localAmount ?? checkout.payment.amount,
                      checkoutInfo?.paymentCurrency || checkout.payment.currency
                    )}
                    {checkoutInfo?.local
                      ? ` (USD ${checkoutInfo.baseAmountUsd.toFixed(2)} at the rate shown above)`
                      : ""}
                  </dd>
                </div>
                <div><dt>Reference</dt><dd>{checkout.payment.reference}</dd></div>
              </dl>
              {bank.instructions ? <p className="panel-note">{bank.instructions}</p> : null}
              <form className="dash-form" onSubmit={submitReference}>
                <div className="field field--full">
                  <label htmlFor="payRef">Transfer reference / teller number</label>
                  <input
                    id="payRef"
                    value={reference}
                    onChange={(event) => setReference(event.target.value)}
                    placeholder="e.g. the reference on your transfer receipt"
                    maxLength={300}
                    required
                  />
                </div>
                <button className="btn btn--primary btn--sm" type="submit" disabled={busy === "submit"}>
                  {busy === "submit" ? "Submitting…" : "I have paid — submit reference"}
                </button>
              </form>
              <p className="panel-note">
                Bank transfers are verified by the SBD team, and the plan activates as soon as they confirm it.
              </p>
            </div>
          ) : null}

          {!checkout.authorizationUrl && !bank ? (
            <div className="form-alert form-alert--error">
              No payment method is set up yet. Message us on WhatsApp (+234 906 392 4288) and we will take your payment
              and activate the plan.
            </div>
          ) : null}

          <p className="panel-note">
            Paying for a plan means you accept our{" "}
            <Link to="/terms-of-service" target="_blank" rel="noopener">Terms of Service</Link> and{" "}
            <Link to="/subscription-policy" target="_blank" rel="noopener">
              Subscription, Billing, Refund and Cancellation Policy
            </Link>
            . Nothing is charged automatically beyond the plan you confirm here.
          </p>

          <div className="panel-actions">
            <button type="button" className="panel-link" onClick={() => setCheckout(null)}>
              Close
            </button>
          </div>
        </section>
      ) : null}

      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Available plans</h2>
            <p>
              Prices are in USD. You pay in your local currency where card payments support it — the exact amount is
              shown before you confirm. Upgrading adds the full new plan allowance to your existing credit balance.
              Unused plan credits end with the plan. Purchased credits stay.
            </p>
          </div>
          <div className="field field--inline">
            <label htmlFor="billingCountry">Paying from</label>
            <select
              id="billingCountry"
              value={country}
              onChange={(event) => setCountry(event.target.value)}
            >
              {COUNTRIES.map((item) => (
                <option key={item.code} value={item.code}>
                  {item.name} — {item.currency}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="plan-grid">
          {data.plans.map((plan) => {
            const current = plan.id === data.planId && data.active;
            /* The plan the customer holds stays on its card after its due date,
               marked Expired, instead of looking like a plan they never had. */
            const lapsed = plan.id === data.planId && expired;
            return (
              <article
                className={`plan-card${current ? " is-current" : ""}${lapsed ? " is-expired" : ""}`}
                key={plan.id}
              >
                <div className="plan-head">
                  <h3>{plan.name}</h3>
                  <span className="plan-price">
                    {plan.custom ? "Custom" : money(plan.price, plan.currency)}
                    <small>{plan.custom ? "" : "/month"}</small>
                  </span>
                </div>
                {lapsed ? (
                  <p className="plan-status plan-status--expired">
                    Expired
                    {data.currentPeriodEnd
                      ? ` on ${new Date(data.currentPeriodEnd).toLocaleDateString("en-GB", {
                          day: "2-digit",
                          month: "short",
                          year: "numeric",
                        })}`
                      : ""}
                    — its allowance and AI access are off until you renew it or upgrade.
                  </p>
                ) : null}
                <p className="plan-billing">{plan.billingNote}</p>
                <ul className="plan-features">
                  {plan.features.map((feature) => (
                    <li key={feature}>{feature}</li>
                  ))}
                </ul>
                {plan.creditLimit != null && plan.creditLimit > 0 ? (
                  <p className="panel-note">
                    {plan.creditLimit.toLocaleString("en-GB")} SBD AI credits included each month · $1 of OpenAI use = 1,000 credits
                  </p>
                ) : null}
                {plan.custom && !current ? (
                  <a className="btn btn--ghost btn--sm" href={WHATSAPP} target="_blank" rel="noreferrer">
                    Talk to us
                  </a>
                ) : (
                  <button
                    type="button"
                    className={`btn btn--sm ${current ? "btn--ghost" : "btn--primary"}`}
                    disabled={current || busy === plan.id}
                    onClick={() => change(plan.id)}
                  >
                    {current
                      ? "Current plan"
                      : busy === plan.id
                        ? online
                          ? "Opening payment…"
                          : "Opening invoice…"
                        : lapsed
                          ? "Renew plan"
                          : plan.price > (data.plan?.price || 0)
                            ? "Upgrade"
                            : "Choose plan"}
                  </button>
                )}
              </article>
            );
          })}
        </div>
        {data.active && !serviceCancelled ? (
          <div className="panel-actions">
            {data.cancelAtPeriodEnd ? null : (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => cancel("end_of_period")}
                disabled={busy === "cancel" || busy === "cancel-now"}
              >
                {busy === "cancel" ? "Scheduling…" : "Cancel at period end"}
              </button>
            )}
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => cancel("immediately")}
              disabled={busy === "cancel" || busy === "cancel-now"}
            >
              {busy === "cancel-now" ? "Cancelling…" : data.cancelAtPeriodEnd ? "Cancel now instead" : "Cancel immediately"}
            </button>
          </div>
        ) : null}
      </section>

      {pending.length ? (
        <section className="panel">
          <div className="panel-head">
            <h2>Waiting for payment</h2>
            <p>Plans activate only after the payment is verified.</p>
          </div>
          <ul className="activity-list">
            {pending.map((payment) => (
              <li key={payment.id}>
                <strong>
                  {payment.reference || "Invoice"} · {formatMoney(
                    payment.localAmount ?? payment.amount,
                    payment.paymentCurrency || payment.currency
                  )}
                  {payment.paymentCurrency && payment.paymentCurrency !== "USD"
                    ? ` (USD ${Number(payment.baseAmountUsd || payment.amount).toFixed(2)})`
                    : ""}
                </strong>
                <span>
                  {payment.planId} plan · {payment.provider || ["paystack", "flutterwave"].includes(payment.method) ? "online" : "bank transfer"}
                  {payment.note ? ` · reference: ${payment.note}` : ""} ·{" "}
                  {payment.note ? "awaiting verification" : "awaiting payment"}
                </span>
                <span className="panel-actions">
                  {online ? (
                    <button
                      type="button"
                      className="panel-link"
                      disabled={busy === `verify-${payment.id}`}
                      onClick={() => verify(payment.id)}
                    >
                      {busy === `verify-${payment.id}` ? "Checking…" : "Check payment"}
                    </button>
                  ) : null}
                </span>
                {payment.kind === "custom" && !payment.note ? (
                  <CustomInvoicePayment
                    payment={payment}
                    bank={bank}
                    onDone={(message) => {
                      setNotice(message);
                      load();
                    }}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="panel">
        <div className="panel-head">
          <h2>Payment history</h2>
          <p>Invoices, payments and their verification. Unused plan credits end with the plan. Purchased credits stay.</p>
        </div>
        {data.payments.length ? (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Reference</th>
                  <th>Plan</th>
                  <th>Price (USD)</th>
                  <th>Paid</th>
                  <th>Status</th>
                  <th>Note</th>
                </tr>
              </thead>
              <tbody>
                {data.payments.map((payment) => (
                  <tr key={payment.id}>
                    <td>{dateFormat.format(new Date(payment.createdAt))}</td>
                    <td>{payment.reference || "—"}</td>
                    <td>{payment.planId}</td>
                    <td>{money(payment.baseAmountUsd || payment.amount, "USD")}</td>
                    <td>
                      {payment.localAmount != null
                        ? formatMoney(payment.localAmount, payment.paymentCurrency)
                        : money(payment.amount, payment.currency)}
                      {payment.fxRate && payment.paymentCurrency !== "USD" ? (
                        <span className="panel-note">1 USD = {Number(payment.fxRate).toFixed(2)} {payment.paymentCurrency}</span>
                      ) : null}
                    </td>
                    <td>
                      <span className={`admin-pill${payment.status === "paid" ? "" : " admin-pill--muted"}`}>
                        {payment.status}
                      </span>
                    </td>
                    <td>
                      {payment.rejectedReason || payment.note || payment.description}
                      <span className="panel-note">
                        <a href={`/api/subscriptions/payments/${payment.id}/receipt`} target="_blank" rel="noreferrer">
                          View receipt
                        </a>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty">No payments yet.</div>
        )}
      </section>
    </div>
  );
}
