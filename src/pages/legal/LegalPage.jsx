import { Link } from "react-router-dom";

const COMPANY = "SBD Solutions — Technology Solutions Company";

/**
 * Shared shell for every legal/policy page. Keeps the wording in one layout so
 * all five documents read the same way and stay reachable from the footer.
 */
export default function LegalPage({ title, intro, updated, summary = [], sections = [], contact = true }) {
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
                  Questions about this page, a privacy request or a billing matter can go to the addresses below.
                  We reply from the same channels published on the contact page.
                </p>
                <ul>
                  <li>
                    Email: <a href="mailto:sbdiam.solutions@gmail.com">sbdiam.solutions@gmail.com</a>
                  </li>
                  <li>
                    WhatsApp:{" "}
                    <a href="https://wa.me/2349063924288" target="_blank" rel="noopener">
                      +234 906 392 4288
                    </a>
                  </li>
                  <li>
                    Phone: <a href="tel:+2348122104576">+234 812 210 4576</a>
                  </li>
                </ul>
                <p className="legal-note">
                  This page describes how SBD Solutions operates its website and platform today. Where a project or
                  subscription is governed by a separate written agreement, that agreement takes precedence for the
                  matters it covers.
                </p>
              </section>
            ) : null}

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
