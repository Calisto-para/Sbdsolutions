import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import { api } from "../../lib/api";
import LiveChat from "../dashboard/LiveChat";
import StaffNotifications from "./StaffNotifications";
import StaffOverview from "./StaffOverview";
import StaffProfile from "./StaffProfile";
import NotificationSetup from "../../components/NotificationSetup";
import ThemeToggle from "../../components/ThemeToggle";

/* Staff workspace.
 *
 * A support representative only ever sees the business support inbox and their
 * own account. The permissions below come from the server; every action is
 * re-checked there, so hiding a control is a convenience, not the authorisation.
 */

const PERMISSION_LABEL = {
  canViewAllQueue: "Whole support queue",
  canResolve: "Resolve conversations",
  canAssign: "Assign conversations",
  canManageStaff: "Team management",
  canEraseData: "Customer data erasure",
};

const TABS = [
  {
    key: "overview",
    label: "My dashboard",
    title: "My dashboard",
    icon: "M4 13h6V4H4v9Zm10 7h6v-9h-6v9ZM4 20h6v-4H4v4Zm10-13h6V4h-6v3Z",
  },
  {
    key: "inbox",
    label: "Support inbox",
    title: "Support inbox",
    icon: "M21 12a8 8 0 0 1-12 7L4 21l1.6-4.4A8 8 0 1 1 21 12Z",
  },
  {
    key: "notifications",
    label: "Notifications",
    title: "Notifications",
    icon: "M12 4a5 5 0 0 1 5 5v4l2 3H5l2-3V9a5 5 0 0 1 5-5Zm-2 15h4",
  },
  {
    key: "profile",
    label: "Profile & settings",
    title: "Profile & settings",
    icon: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8 0a8 8 0 0 1-.2 1.7l2 1.5-2 3.4-2.3-1a8 8 0 0 1-2.9 1.7L14 25h-4l-.6-2.7a8 8 0 0 1-2.9-1.7l-2.3 1-2-3.4 2-1.5A8 8 0 0 1 4 15c0-.6.1-1.2.2-1.7l-2-1.5 2-3.4 2.3 1a8 8 0 0 1 2.9-1.7L10 5h4l.6 2.7a8 8 0 0 1 2.9 1.7l2.3-1 2 3.4-2 1.5c.1.5.2 1.1.2 1.7Z",
  },
];

export default function StaffDashboard({ initialConversationId = "" }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [context, setContext] = useState(null);
  const [error, setError] = useState("");
  const [activeTab, setActiveTab] = useState("overview");
  const [menuOpen, setMenuOpen] = useState(false);
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    api("/staff/me")
      .then(setContext)
      .catch((err) => setError(err.message));
  }, []);

  /* The badge is the same scoped count the notification page uses, so it can
     never include the owner's private alerts. */
  useEffect(() => {
    if (!user) return undefined;
    let cancelled = false;
    const load = () => {
      api("/notifications?limit=1")
        .then((data) => {
          if (!cancelled) setUnread(Number(data.unread || 0));
        })
        .catch(() => {});
    };
    load();
    window.addEventListener("sbd:notifications", load);
    return () => {
      cancelled = true;
      window.removeEventListener("sbd:notifications", load);
    };
  }, [user]);

  const openConversationId = params.get("conversation") || initialConversationId;

  const businessName = context?.businessName || "Your business";

  const go = (tab, conversation = "") => {
    setMenuOpen(false);
    setActiveTab(tab);
    setParams(conversation ? { conversation } : {});
    window.scrollTo(0, 0);
  };

  const active = TABS.find((tab) => tab.key === activeTab) || TABS[0];

  return (
    <div className="dash dash--staff">
      <aside className={`dash-side${menuOpen ? " is-open" : ""}`}>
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
          {TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              className={activeTab === tab.key ? "is-active" : ""}
              onClick={() => go(tab.key)}
            >
              <svg viewBox="0 0 26 30" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <path d={tab.icon} />
              </svg>
              <span>{tab.label}</span>
              {tab.key === "notifications" && unread > 0 ? (
                <span className="dash-nav-badge" aria-label={`${unread} unread notifications`}>
                  {unread > 99 ? "99+" : unread}
                </span>
              ) : null}
            </button>
          ))}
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
          <button
            type="button"
            className="dash-burger"
            aria-label="Toggle staff menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
          >
            ☰
          </button>
          <div>
            <h1 className="dash-title">{active.title}</h1>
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
          <ThemeToggle />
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
            <NotificationSetup userId={user?.id} />
            {activeTab === "overview" ? (
              <StaffOverview
                context={context}
                onOpenConversation={(id) => go("inbox", id)}
                onOpenInbox={() => go("inbox")}
              />
            ) : null}
            {activeTab === "inbox" ? (
              <div className="dash-stack">
                <LiveChat staffMode initialConversationId={openConversationId} />
              </div>
            ) : null}
            {activeTab === "notifications" ? (
              <StaffNotifications onNavigate={(conversation) => go(conversation ? "inbox" : "notifications", conversation)} />
            ) : null}
            {activeTab === "profile" ? <StaffProfile context={context} /> : null}
          </div>
        )}
      </div>
    </div>
  );
}
