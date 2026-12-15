import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../lib/api";
import { useAuth } from "../../context/AuthContext";
import ThemeToggle from "../../components/ThemeToggle";
import NotFound from "../NotFound";
import AdminSignIn from "./AdminSignIn";
import AdminOverview from "./AdminOverview";
import AdminUsers from "./AdminUsers";
import AdminConversations from "./AdminConversations";
import AdminPlatform from "./AdminPlatform";
import AdminPayments from "./AdminPayments";
import AdminCreditPacks from "./AdminCreditPacks";
import AdminProjects from "./AdminProjects";
import AdminSupport from "./AdminSupport";
import AdminCustomRequests from "./AdminCustomRequests";
import AdminRevenue from "./AdminRevenue";
import AdminNotifications from "./AdminNotifications";
import AdminIntegrations from "./AdminIntegrations";
import AdminSubscriptions from "./AdminSubscriptions";
import AdminMarketing from "./AdminMarketing";
import AdminReviews from "./AdminReviews";

const SECTIONS = [
  { key: "overview", label: "Overview" },
  { key: "users", label: "Customers" },
  { key: "platform", label: "Businesses & usage" },
  { key: "revenue", label: "Revenue & reports" },
  { key: "marketing", label: "Marketing & acquisition" },
  { key: "notifications", label: "Notifications" },
  { key: "subscriptions", label: "Subscriptions" },
  { key: "payments", label: "Payments" },
  { key: "integrations", label: "Integrations" },
  { key: "credits", label: "Credit packs" },
  { key: "projects", label: "Project enquiries" },
  { key: "reviews", label: "Reviews" },
  { key: "custom", label: "Custom requests" },
  { key: "support", label: "Support tickets" },
  { key: "conversations", label: "Conversations" },
];

/* Unlisted operator area. Nothing in the public site or the customer dashboard
   links here; non-admins see the ordinary "page does not exist" screen. */
export default function Admin() {
  const { user, status, logout } = useAuth();
  const [params, setParams] = useSearchParams();
  /* A notification link carries the screen in the URL, so clicking one opens
     the payment, account or ticket it is about instead of the overview. */
  const requestedTab = params.get("tab") || "overview";
  const tab = SECTIONS.some((section) => section.key === requestedTab)
    ? requestedTab
    : "overview";
  const [menuOpen, setMenuOpen] = useState(false);
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    const tag = document.createElement("meta");
    tag.setAttribute("name", "robots");
    tag.setAttribute("content", "noindex, nofollow");
    document.head.appendChild(tag);
    return () => tag.remove();
  }, []);

  useEffect(() => {
    if (user?.role === "admin") document.title = "Operations | SBD Solutions";
  }, [user]);

  /* The badge counts the same feed the Notifications page shows, so it never
     disagrees with the list. */
  useEffect(() => {
    if (user?.role !== "admin") return undefined;
    let live = true;
    const load = () =>
      api("/admin/notifications")
        .then((data) => {
          if (live) setUnread(Number(data.unread || 0));
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, 60000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [user]);

  if (status === "loading") return <div className="dash-loading">Loading…</div>;
  if (!user) return <AdminSignIn />;
  if (user.role !== "admin") return <NotFound />;

  const go = (next) => {
    setParams(next && next !== "overview" ? { tab: next } : {});
    setMenuOpen(false);
    window.scrollTo(0, 0);
  };

  return (
    <div className="dash admin">
      <aside className={`dash-side${menuOpen ? " is-open" : ""}`}>
        <span className="dash-brand">
          <img className="dash-brand-tile" src="/brand/sbd-solutions-mark.png" alt="" width="34" height="34" />
          <span>Operations</span>
        </span>
        <nav className="dash-nav" aria-label="Operations sections">
          {SECTIONS.map((section) => (
            <button
              key={section.key}
              type="button"
              className={tab === section.key ? "is-active" : ""}
              onClick={() => go(section.key)}
            >
              <span>{section.label}</span>
            </button>
          ))}
        </nav>
        <div className="dash-side-foot">
          <button
            type="button"
            className="dash-side-link"
            onClick={async () => {
              await logout();
              window.location.href = "/admin";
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
            aria-label="Toggle menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
          >
            ☰
          </button>
          <div>
            <h1 className="dash-title">{SECTIONS.find((section) => section.key === tab)?.label}</h1>
            <p className="dash-sub">{user.email}</p>
          </div>
          <button
            type="button"
            className="btn btn--ghost btn--sm admin-bell"
            aria-label={`Notifications${unread ? `, ${unread} unread` : ""}`}
            onClick={() => go("notifications")}
          >
            Notifications{unread ? ` · ${unread}` : ""}
          </button>
          <div className="dash-user">
            <span className="dash-avatar" aria-hidden="true">
              {(user.fullName || "S").trim().charAt(0).toUpperCase()}
            </span>
            <span className="dash-user-name">{user.fullName}</span>
          </div>
          <ThemeToggle />
        </header>

        <div className="dash-body">
          {tab === "overview" ? <AdminOverview onOpenUser={() => go("users")} /> : null}
          {tab === "users" ? <AdminUsers /> : null}
          {tab === "platform" ? <AdminPlatform /> : null}
          {tab === "payments" ? <AdminPayments /> : null}
          {tab === "credits" ? <AdminCreditPacks /> : null}
          {tab === "projects" ? <AdminProjects /> : null}
          {tab === "reviews" ? <AdminReviews /> : null}
          {tab === "conversations" ? <AdminConversations /> : null}
          {tab === "custom" ? <AdminCustomRequests /> : null}
          {tab === "support" ? <AdminSupport /> : null}
          {tab === "revenue" ? <AdminRevenue /> : null}
          {tab === "marketing" ? <AdminMarketing /> : null}
          {tab === "subscriptions" ? <AdminSubscriptions /> : null}
          {tab === "notifications" ? <AdminNotifications /> : null}
          {tab === "integrations" ? <AdminIntegrations /> : null}
        </div>
      </div>
    </div>
  );
}
