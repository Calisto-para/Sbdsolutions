import { useEffect, useState } from "react";
import { api } from "../../lib/api";

const number = (value) => Number(value || 0).toLocaleString("en-GB");
const limitText = (limit) => (limit == null ? "No fixed limit" : number(limit));

/* Read-only view of this account's WhatsApp channel. The owner can see the
   plan, replies used and replies left. There is nothing here that pretends to
   connect a provider yet. */
export default function WhatsApp() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api("/whatsapp")
      .then(setData)
      .catch((err) => setError(err.message));
  }, []);

  if (error) return <div className="form-alert form-alert--error">{error}</div>;
  if (!data) return <div className="dash-loading">Loading WhatsApp…</div>;

  if (!data.enabled) {
    return (
      <div className="dash-stack">
        <section className="panel">
          <div className="panel-head">
            <h2>WhatsApp</h2>
          </div>
          <p className="panel-note">
            WhatsApp is not switched on for this account yet. The SBD team turns it on after the plan is agreed. Once it
            is on, this page shows your plan, replies used and replies left.
          </p>
        </section>
      </div>
    );
  }

  return (
    <div className="dash-stack">
      <section className="panel">
        <div className="panel-head panel-head--row">
          <h2>WhatsApp</h2>
          <span className={`admin-pill${data.channel.status === "active" ? "" : " admin-pill--muted"}`}>
            {data.channel.status === "active" ? "On" : "Stopped"}
          </span>
        </div>
        <dl className="admin-facts">
          <div>
            <dt>Business number</dt>
            <dd>{data.channel.businessNumber || "—"}</dd>
          </div>
          <div>
            <dt>Plan</dt>
            <dd>
              {data.plan.name} · ${data.plan.price.toFixed(2)}/month
            </dd>
          </div>
          <div>
            <dt>Replies used</dt>
            <dd>
              {number(data.repliesUsed)} of {limitText(data.plan.replyLimit)}
            </dd>
          </div>
          <div>
            <dt>Replies left</dt>
            <dd>{data.repliesLeft == null ? "No fixed limit" : number(data.repliesLeft)}</dd>
          </div>
          <div>
            <dt>Customers used</dt>
            <dd>
              {number(data.customersUsed)} of {limitText(data.plan.customerLimit)}
            </dd>
          </div>
          <div>
            <dt>This month started</dt>
            <dd>{new Date(data.channel.periodStartedAt).toLocaleDateString("en-GB")}</dd>
          </div>
        </dl>
        {data.canReply ? (
          <p className="panel-note">The WhatsApp AI can reply now.</p>
        ) : (
          <p className="form-alert form-alert--error">{data.reason}</p>
        )}
        <p className="panel-note">
          This page is read only. Replies are counted against the plan limit. The owner cannot connect a provider from
          here; the SBD team sets that up.
        </p>
      </section>
    </div>
  );
}
