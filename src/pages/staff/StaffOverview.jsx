import { useEffect, useState } from "react";
import { api } from "../../lib/api";

const dateFormat = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

const ACTION_LABEL = {
  "conversation.accept": "Accepted a support request",
  "conversation.reply": "Replied to a customer",
  "conversation.resolved": "Resolved a conversation",
  "conversation.assigned": "Conversation assigned",
  "conversation.takeover": "Took over a conversation",
  "conversation.returned_to_ai": "Returned a conversation to the assistant",
  "conversation.data_erased": "Erased customer data",
  "staff.accepted": "Joined the support team",
};

const statusLabel = {
  human_active: "You are handling",
  human_requested: "Waiting",
  ai_active: "Assistant handling",
  open: "Assistant handling",
  resolved: "Resolved",
};

/* A representative's own dashboard: only their workload, their activity and
   the conversations assigned to them. The server scopes every figure to the
   staff record behind the session. */
export default function StaffOverview({ context, onOpenConversation, onOpenInbox }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api("/staff/me/overview")
      .then(setData)
      .catch((err) => setError(err.message));
  }, []);

  if (error) return <div className="form-alert form-alert--error">{error}</div>;
  if (!data) return <div className="dash-loading">Loading your activity…</div>;

  const stats = [
    { label: "Conversations you are handling", value: data.counts.activeAssigned },
    { label: "Resolved by you", value: data.counts.resolvedTotal },
    { label: "Replies in the last 7 days", value: data.counts.replies7d },
    { label: "Waiting in the queue", value: data.counts.waiting },
    { label: "Unread notifications", value: data.counts.unread },
  ];

  return (
    <div className="dash-stack">
      <section className="panel">
        <div className="panel-head">
          <h2>Welcome back, {data.profile.fullName || "there"}</h2>
          <p>
            {data.profile.role === "manager" ? "Support manager" : "Support agent"} for{" "}
            {context?.businessName || data.profile.businessName}.{" "}
            {data.profile.acceptedAt ? `Seat active since ${dateFormat.format(new Date(data.profile.acceptedAt))}.` : ""}
          </p>
        </div>
        <div className="stat-grid">
          {stats.map((stat) => (
            <div className="stat-card" key={stat.label}>
              <span className="stat-value">{stat.value}</span>
              <span className="stat-label">{stat.label}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Conversations assigned to you</h2>
            <p>The customer chats currently in your hands.</p>
          </div>
          <button type="button" className="panel-link" onClick={onOpenInbox}>
            Open support inbox
          </button>
        </div>
        {data.assigned.length ? (
          <ul className="activity-list">
            {data.assigned.map((item) => (
              <li key={item.id}>
                <button type="button" className="notification-main" onClick={() => onOpenConversation(item.id)}>
                  <span className="notification-body">
                    <strong>{item.visitorName || item.title || "Website visitor"}</strong>
                    <span>{item.lastMessage || "No messages yet."}</span>
                    <small>
                      {statusLabel[item.status] || item.status} · {dateFormat.format(new Date(item.lastActivityAt))}
                    </small>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="empty">Nothing is assigned to you right now. Accepted requests appear here.</div>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Your recent activity</h2>
          <p>Actions recorded against your support seat.</p>
        </div>
        {data.activity.length ? (
          <ul className="activity-list">
            {data.activity.map((item) => (
              <li key={item.id}>
                <strong>{ACTION_LABEL[item.action] || item.action.replace(/[._]/g, " ")}</strong>
                <span>{dateFormat.format(new Date(item.createdAt))}</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="empty">No activity yet. Accept or reply to a conversation in the inbox to begin.</div>
        )}
      </section>
    </div>
  );
}
