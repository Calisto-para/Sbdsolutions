import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import { api } from "../../lib/api";
import LiveChat from "../dashboard/LiveChat";

/* Staff workspace.
 *
 * A support representative only ever sees the business support inbox. The
 * permissions below come from the server; every action is re-checked there,
 * so hiding a control is a convenience, not the authorisation.
 */

const PERMISSION_LABEL = {
  canViewAllQueue: "Whole support queue",
  canResolve: "Resolve conversations",
  canAssign: "Assign conversations",
  canManageStaff: "Team management",
  canEraseData: "Customer data erasure",
};

const alertTime = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

export default function StaffDashboard({ initialConversationId = "" }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [context, setContext] = useState(null);
  const [error, setError] = useState("");
  const [alerts, setAlerts] = useState({ unread: 0, notifications: [] });
  const [prefs, setPrefs] = useState(null);
  const [prefBusy, setPrefBusy] = useState("");
  const [settingsNote, setSettingsNote] = useState("");

  useEffect(() => {
    api("/notifications/preferences")
      .then((data) => setPrefs(data.preferences))
      .catch(() => {});
  }, []);

  /* A representative manages only their own notification preferences. The
     server writes them against the signed-in account, never the owner's. */
  async function togglePref(key, value) {
    setPrefBusy(key);
    setSettingsNote("");
    try {
      const result = await api("/notifications/preferences", {
        method: "PATCH",
        body: { [key]: value },
      });
      setPrefs(result.preferences);
      setSettingsNote("Saved.");
    } catch (err) {
      setSettingsNote(err.message || "Could not save that preference.");
    } finally {
      setPrefBusy("");
    }
  }

  useEffect(() => {
    api("/staff/me")
      .then(setContext)
      .catch((err) => setError(err.message));
  }, []);

  /* A representative only ever receives notifications for their own seat and
     the business that invited them; the server applies that scope. The list and
     the unread count come from the same response. */
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      api("/notifications?limit=6")
        .then((data) => {
          if (cancelled) return;
          setAlerts({ unread: Number(data.unread || 0), notifications: data.notifications || [] });
        })
        .catch(() => {});
    };
    load();
    window.addEventListener("sbd:notifications", load);
    return () => {
      cancelled = true;
      window.removeEventListener("sbd:notifications", load);
    };
  }, []);

  const openConversationId = params.get("conversation") || initialConversationId;

  function openAlert(item) {
    if (!item.read) {
      api(`/notifications/${item.id}/read`, { method: "POST" })
        .then((data) => {
          setAlerts((current) => ({
            unread: Number(data.unread ?? current.unread),
            notifications: current.notifications.map((row) =>
              row.id === item.id ? { ...row, read: true } : row
            ),
          }));
          window.dispatchEvent(new CustomEvent("sbd:notifications"));
        })
        .catch(() => {});
    }
    const conversationId = item.conversationId || "";
    if (conversationId) setParams({ conversation: conversationId });
  }

  async function markAllAlerts() {
    try {
      const data = await api("/notifications/read-all", { method: "POST" });
      setAlerts((current) => ({
        unread: Number(data.unread || 0),
        notifications: current.notifications.map((row) => ({ ...row, read: true })),
      }));
      window.dispatchEvent(new CustomEvent("sbd:notifications"));
    } catch {
      /* the list keeps its previous state; nothing is hidden from the rep */
    }
  }

  const businessName = context?.businessName || "Your business";

  return (
    <div className="dash dash--staff">
      <aside className="dash-side">
        <Link className="dash-brand" to="/">
          <img className="dash-brand-tile" src="/brand/sbd-solutions-mark.png" alt="" width="34" height="34" />
          <span>SBD Solutions</span>
        </Link>
        <div className="staff-seat">
          <span className="admin-pill">Support seat</span>
          <strong>{businessName}</strong>
          <span className="ticket-meta">{context?.staff?.role === "manager" ? "Support manager" : "Support agent"}</span>
        </div>
        <nav className="dash-nav" aria-label="Staff sections">
          <button type="button" className="is-active">
            <svg viewBox="0 0 26 30" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M21 12a8 8 0 0 1-12 7L4 21l1.6-4.4A8 8 0 1 1 21 12Z" />
            </svg>
            <span>Support inbox</span>
          </button>
        </nav>
        <div className="staff-seat">
          <span className="ticket-meta">Your permissions</span>
          {Object.entries(context?.permissions || {})
            .filter(([, allowed]) => allowed)
            .map(([key]) => (
              <span key={key} className="badge">
                {PERMISSION_LABEL[key] || key}
              </span>
            ))}
        </div>
        <div className="dash-side-foot">
          <Link to="/" className="dash-side-link">View website</Link>
          <button
            type="button"
            className="dash-side-link"
            onClick={async () => {
              await logout();
              window.location.href = "/login";
            }}
          >
            Sign out
          </button>
        </div>
      </aside>

      <div className="dash-main">
        <header className="dash-top">
          <div>
            <h1 className="dash-title">Support inbox</h1>
            <p className="dash-sub">
              {businessName} · {user?.email}
            </p>
          </div>
          <div className="dash-user">
            <span className="dash-avatar" aria-hidden="true">
              {(user?.fullName || "S").trim().charAt(0).toUpperCase()}
            </span>
            <span className="dash-user-name">{user?.fullName}</span>
          </div>
        </header>

        {error ? (
          <div className="dash-body">
            <div className="form-alert form-alert--error">
              {error}{" "}
              <button type="button" className="panel-link" onClick={() => navigate("/login")}>
                Sign in again
              </button>
            </div>
          </div>
        ) : !context ? (
          <div className="dash-loading">Loading your support inbox…</div>
        ) : (
          <div className="dash-body">
            <div className="dash-stack">
              {alerts.notifications.length ? (
                <section className="panel">
                  <div className="panel-head panel-head--row">
                    <div>
                      <h2>
                        Your notifications
                        {alerts.unread ? <span className="dash-nav-badge">{alerts.unread}</span> : null}
                      </h2>
                      <p className="ticket-meta">
                        {alerts.unread
                          ? `${alerts.unread} unread for your support seat.`
                          : "You are all caught up."}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="panel-link"
                      onClick={markAllAlerts}
                      disabled={!alerts.unread}
                    >
                      Mark all read
                    </button>
                  </div>
                  <ul className="notification-list">
                    {alerts.notifications.map((item) => (
                      <li key={item.id} className={item.read ? "" : "is-unread"}>
                        <button type="button" className="notification-main" onClick={() => openAlert(item)}>
                          <span className={`notification-dot notification-dot--${item.level}`} aria-hidden="true" />
                          <span className="notification-body">
                            <strong>{item.title}</strong>
                            <span>{item.body}</span>
                            <small>{alertTime.format(new Date(item.createdAt))}{item.read ? " · read" : " · unread"}</small>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              <section className="panel">
                <div className="panel-head">
                  <h2>Your settings</h2>
                  <p>
                    Only your own notifications and preferences. Business billing and owner settings are not available to
                    support seats.
                    {settingsNote ? <span className="panel-note"> {settingsNote}</span> : null}
                  </p>
                </div>
                <div className="pref-grid">
                  {[
                    { key: "email", label: "Email notifications", note: "Alerts sent to your own account email." },
                    { key: "humanRequests", label: "Support requests", note: "A visitor asks for a person." },
                    { key: "newMessages", label: "Assigned messages", note: "A customer replies in a chat you handle." },
                    { key: "unanswered", label: "Unanswered conversations", note: "Chats waiting for a reply." },
                    { key: "push", label: "Phone notifications", note: "Push to the devices you enable." },
                  ].map((item) => (
                    <label className="pref-row" key={item.key}>
                      <span>
                        <strong>{item.label}</strong>
                        <small>{item.note}</small>
                      </span>
                      <input
                        type="checkbox"
                        checked={Boolean(prefs?.[item.key])}
                        disabled={prefBusy === item.key || !prefs}
                        onChange={(event) => togglePref(item.key, event.target.checked)}
                      />
                    </label>
                  ))}
                </div>
              </section>
              <LiveChat staffMode initialConversationId={openConversationId} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
