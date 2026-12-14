import { Link } from "react-router-dom";
import ThemeToggle from "../ThemeToggle";

export default function AuthShell({ title, intro, children, footer }) {
  return (
    <section className="auth-page">
      <ThemeToggle className="theme-toggle theme-toggle--float" />
      <div className="container auth-grid">
        <aside className="auth-aside">
          <Link className="brand brand--stacked" to="/" aria-label="SBD Solutions home">
            <img
              className="brand-logo brand-logo--light"
              src="/brand/sbd-solutions-logo-light.png"
              alt="SBD Solutions"
              width="205"
              height="52"
            />
          </Link>
          <h2>Your AI assistant, built on what your business already knows.</h2>
          <ul className="auth-points">
            <li>Create and train assistants on your own content</li>
            <li>Test conversations before customers see them</li>
            <li>One private dashboard for every account</li>
          </ul>
          <p className="auth-support">
            Need a hand? <a href="https://wa.me/2349063924288" target="_blank" rel="noopener">Message us on WhatsApp</a>
          </p>
        </aside>

        <div className="auth-card">
          <h1>{title}</h1>
          {intro ? <p className="auth-intro">{intro}</p> : null}
          {children}
          {footer ? <div className="auth-footer">{footer}</div> : null}
        </div>
      </div>
    </section>
  );
}
