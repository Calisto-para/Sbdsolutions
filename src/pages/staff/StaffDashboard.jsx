import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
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

export default function StaffDashboard() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [context, setContext] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api("/staff/me")
      .then(setContext)
      .catch((err) => setError(err.message));
  }, []);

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
            <LiveChat staffMode />
          </div>
        )}
      </div>
    </div>
  );
}
