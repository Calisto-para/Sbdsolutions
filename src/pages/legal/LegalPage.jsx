import { Link } from "react-router-dom";

const COMPANY = "SBD Solutions";
const CONTACT_EMAIL = "sbdiam.solutions@gmail.com";

/* Every policy links to the others, so a reader is never stuck on one page. */
const POLICIES = [
  { to: "/terms-of-service", label: "Terms of Service" },
  { to: "/privacy-policy", label: "Privacy Policy" },
  { to: "/cookie-policy", label: "Cookie Policy" },
  { to: "/acceptable-use-policy", label: "Acceptable Use Policy" },
  { to: "/billing-policy", label: "Subscription, Billing, Refund and Cancellation Policy" },
];

/**
 * Shared shell for every legal/policy page. Keeps the wording in one layout so
 * all five documents read the same way and stay reachable from the footer.
 *
 * A section can carry plain paragraphs, bullet lists, defined terms
 * (`list`), and numbered clauses (`clauses`). The clause numbers follow the
 * section number (1.1, 1.2, ...), which is what a reader expects from a
 * commercial policy.
 */
export default function LegalPage({ title, intro, updated, summary = [], sections = [], contact = true }) {
  const current = typeof window !== "undefined" ? window.location.pathname : "";
  const others = POLICIES.filter((policy) => policy.to !== current);

  return (
    <div className="legal-page">
      <section className="page-hero legal-hero">
        <div className="container page-hero-grid">
          <div>
            <nav className="breadcrumb" aria-label="Breadcrumb">
              <Link to="/">Home</Link>
              <i>/</i>
              <span>{title}</span>
            </nav>
            <h1>{title}</h1>
            <p className="lead">{intro}</p>
            <p className="legal-meta">
              <span>{COMPANY}</span>
              {updated ? <span>Last updated: {updated}</span> : null}
            </p>
          </div>
          {summary.length ? (
            <aside className="page-tag legal-summary">
              <strong>In short</strong>
              <ul>
                {summary.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </aside>
          ) : null}
        </div>
      </section>

      <section className="section">
        <div className="container legal-layout">
          <nav className="legal-toc" aria-label={`${title} contents`}>
            <strong>On this page</strong>
            <ol>
              {sections.map((section, index) => (
                <li key={section.id}>
                  <a href={`#${section.id}`}>
                    {String(index + 1).padStart(2, "0")}. {section.heading}
                  </a>
                </li>
              ))}
              {contact ? (
                <li>
                  <a href="#contact-us">{String(sections.length + 1).padStart(2, "0")}. Contact us</a>
                </li>
              ) : null}
            </ol>
          </nav>

          <article className="legal-body">
            {sections.map((section, index) => (
              <section id={section.id} key={section.id}>
                <h2>
                  <span aria-hidden="true">{String(index + 1).padStart(2, "0")}</span> {section.heading}
                </h2>
                {(section.paragraphs || []).map((paragraph) => (
                  <p key={paragraph}>{paragraph}</p>
                ))}
                {section.bullets?.length ? (
                  <ul>
                    {section.bullets.map((bullet) => (
                      <li key={bullet}>{bullet}</li>
                    ))}
                  </ul>
                ) : null}
                {section.clauses?.length ? (
                  <ol className="legal-clauses">
                    {section.clauses.map((clause, clauseIndex) => (
                      <li key={clause} data-number={`${index + 1}.${clauseIndex + 1}`}>
                        {clause}
                      </li>
                    ))}
                  </ol>
                ) : null}
                {section.list?.length ? (
                  <dl className="legal-list">
                    {section.list.map((item) => (
                      <div key={item.term}>
                        <dt>{item.term}</dt>
                        <dd>{item.description}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
                {section.paragraphsAfter?.length
                  ? section.paragraphsAfter.map((paragraph) => <p key={paragraph}>{paragraph}</p>)
                  : null}
              </section>
            ))}

            {contact ? (
              <section id="contact-us">
                <h2>
                  <span aria-hidden="true">{String(sections.length + 1).padStart(2, "0")}</span> Contact us
                </h2>
                <p>
                  SBD Solutions operates from Nigeria and answers policy, privacy and billing questions by email. Write
                  to <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> from the address on your account where you
                  can, so we can find the right record quickly. We reply from the same channels published on the contact
                  page.
                </p>
                <ul>
                  <li>
                    Email: <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
                  </li>
                  <li>Business name: SBD Solutions</li>
                  <li>Operating from: Nigeria</li>
                </ul>
                <p className="legal-note">
                  This page describes how SBD Solutions operates its website and platform today. Where a project,
                  custom plan or subscription is governed by a separate written agreement, that agreement governs the
                  matters it covers.
                </p>
              </section>
            ) : null}

            <nav className="legal-related" aria-label="Other policies">
              <strong>Other policies</strong>
              <ul>
                {others.map((policy) => (
                  <li key={policy.to}>
                    <Link to={policy.to}>{policy.label}</Link>
                  </li>
                ))}
              </ul>
            </nav>

            <p className="legal-back">
              <Link to="/contact">Contact SBD Solutions</Link>
              <Link to="/pricing">View plans and pricing</Link>
            </p>
          </article>
        </div>
      </section>
    </div>
  );
}
