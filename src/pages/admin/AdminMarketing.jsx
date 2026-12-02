import { useEffect, useState } from "react";
import { api } from "../../lib/api";

const pct = (value) => `${Number(value || 0).toFixed(1)}%`;

const title = (value) => String(value || "").replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/* Marketing and acquisition analytics.
 *
 * Every number is counted from stored project enquiries, chat leads, accounts
 * and conversations. "Matched accounts" counts exact email matches between a
 * website enquiry and an existing non-operator account — an honest lower bound,
 * because a customer may register with a different address.
 */
export default function AdminMarketing() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    setError("");
    setData(null);
    api(`/admin/marketing?days=${days}`)
      .then(setData)
      .catch((err) => setError(err.message));
  }, [days]);

  if (error) return <div className="form-alert form-alert--error">{error}</div>;
  if (!data) return <div className="dash-loading">Loading marketing analytics…</div>;

  const stats = [
    { label: "Website enquiries", value: data.enquiries.inRange, note: `${data.enquiries.total} all time` },
    { label: "Enquiries quoted", value: data.enquiries.quoted, note: `${pct(data.enquiries.quoteRate)} of enquiries` },
    { label: "Enquiries won", value: data.enquiries.paid, note: `${pct(data.enquiries.winRate)} paid` },
    { label: "Enquiries matched to accounts", value: data.enquiries.matchedAccounts, note: "exact email match" },
    { label: "Chat leads captured", value: data.leads.inRange, note: `${data.leads.total} all time` },
    { label: "Leads with contact details", value: data.leads.contactable, note: `${pct(data.leads.contactRate)} of leads` },
    { label: "Leads converted", value: data.leads.converted, note: `${pct(data.leads.conversionRate)} · ${data.leads.convertedAllTime} all time` },
    { label: "New accounts", value: data.accounts.inRange, note: `${data.accounts.total} total` },
    { label: "Conversations started", value: data.conversations.inRange, note: `${data.conversations.website} website chat` },
  ];

  return (
    <div className="dash-stack">
      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Marketing and acquisition</h2>
            <p>
              Enquiry, lead and account activity from stored records. Conversion means a lead was explicitly marked
              converted or an enquiry payment was recorded as paid — nothing here is estimated.
            </p>
          </div>
          <div className="admin-filters">
            <select value={days} onChange={(event) => setDays(Number(event.target.value))} aria-label="Reporting period">
              {[30, 90, 180, 365].map((value) => (
                <option key={value} value={value}>
                  Last {value} days
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="stat-grid admin-stat-grid">
          {stats.map((stat) => (
            <div className="stat-card" key={stat.label}>
              <span className="stat-value">{stat.value}</span>
              <span className="stat-label">{stat.label}</span>
              <span className="ticket-meta">{stat.note}</span>
            </div>
          ))}
        </div>
      </section>

      <div className="dash-columns">
        <section className="panel">
          <div className="panel-head">
            <h2>Enquiries by service</h2>
            <p>Project enquiries received in this period.</p>
          </div>
          <table className="admin-table">
            <thead>
              <tr>
                <th>Service</th>
                <th>Enquiries</th>
              </tr>
            </thead>
            <tbody>
              {data.enquiries.byService.length === 0 ? (
                <tr>
                  <td colSpan={2}>No enquiries in this period.</td>
                </tr>
              ) : (
                data.enquiries.byService.map((row) => (
                  <tr key={row.service}>
                    <td>{row.service}</td>
                    <td>{row.count}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2>Lead funnel</h2>
            <p>Chat leads by their current conversion stage.</p>
          </div>
          <table className="admin-table">
            <thead>
              <tr>
                <th>Stage</th>
                <th>Leads</th>
              </tr>
            </thead>
            <tbody>
              {data.leads.byStatus.length === 0 ? (
                <tr>
                  <td colSpan={2}>No leads in this period.</td>
                </tr>
              ) : (
                data.leads.byStatus.map((row) => (
                  <tr key={row.status}>
                    <td>{title(row.status)}</td>
                    <td>{row.count}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </section>
      </div>

      <section className="panel">
        <div className="panel-head">
          <h2>Lead sources</h2>
          <p>Where captured leads came from.</p>
        </div>
        <table className="admin-table">
          <thead>
            <tr>
              <th>Source</th>
              <th>Leads</th>
            </tr>
          </thead>
          <tbody>
            {data.leads.bySource.length === 0 ? (
              <tr>
                <td colSpan={2}>No leads in this period.</td>
              </tr>
            ) : (
              data.leads.bySource.map((row) => (
                <tr key={row.source}>
                  <td>{title(row.source)}</td>
                  <td>{row.count}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>
    </div>
  );
}
