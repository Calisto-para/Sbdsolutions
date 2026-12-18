import { Link } from "react-router-dom";
import { useApprovedReviews } from "../lib/reviews";

export default function Footer() {
  const year = new Date().getFullYear();
  /* The reviews page is only linked once something is approved and published. */
  const reviews = useApprovedReviews();

  return (
    <footer className="site-footer">
      <div className="container">
        <div className="footer-grid">
          <div className="footer-brand">
            <Link className="brand" to="/" aria-label="SBD Solutions home">
              <img
                className="brand-logo brand-logo--light"
                src="/brand/sbd-solutions-logo-light.png"
                alt="SBD Solutions — Intelligent Technology. Smarter Business."
                width="205"
                height="52"
              />
            </Link>
          </div>
          <div className="footer-col">
            <h3>Company</h3>
            <Link to="/about">About Us</Link>
            <Link to="/products">Products</Link>
            <Link to="/projects">Projects</Link>
            <Link to="/pricing">Pricing</Link>
            <Link to="/who-we-help">Who We Help</Link>
            {reviews?.count ? <Link to="/reviews">Customer Reviews</Link> : null}
            <Link to="/contact">Contact</Link>
          </div>
          <div className="footer-col">
            <h3>Services</h3>
            <Link to="/services#ai-solutions">AI Solutions</Link>
            <Link to="/services#automation">Business Automation</Link>
            <Link to="/services#software-development">Software Development</Link>
            <Link to="/services#software-development">Web Development</Link>
            <Link to="/pricing">Project pricing</Link>
          </div>
          <div className="footer-col">
            <h3>Contact</h3>
            <a className="contact-line" href="https://wa.me/2349063924288" target="_blank" rel="noopener">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <path d="M21 12a8 8 0 0 1-12 7L4 21l1.6-4.4A8 8 0 1 1 21 12Z" />
                <path d="M9 10c0 3 2.4 4.8 4.8 4.8" />
              </svg>
              WhatsApp
            </a>
            <a className="contact-line" href="mailto:sbdiam.solutions@gmail.com">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <rect x="3" y="5" width="18" height="14" rx="2" />
                <path d="m3 7 9 6 9-6" />
              </svg>
              sbdiam.solutions@gmail.com
            </a>
            <a className="contact-line" href="tel:+2348122104576">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <path d="M7 3h3l2 5-2.5 1.5a12 12 0 0 0 5 5L16 12l5 2v3a2 2 0 0 1-2.2 2A16 16 0 0 1 5 5.2 2 2 0 0 1 7 3Z" />
              </svg>
              +234 812 210 4576
            </a>
            <a className="contact-line" href="tel:+18044850567">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <path d="M7 3h3l2 5-2.5 1.5a12 12 0 0 0 5 5L16 12l5 2v3a2 2 0 0 1-2.2 2A16 16 0 0 1 5 5.2 2 2 0 0 1 7 3Z" />
              </svg>
              Call us: +1 (804) 485-0567
            </a>
            <p className="contact-note">Calls go to voicemail when the owner is not available.<br />Mon–Fri, 9:00–18:00 Lagos time (WAT)</p>
          </div>
        </div>
        <nav className="footer-legal" aria-label="Legal and policies">
          <Link to="/privacy-policy">Privacy Policy</Link>
          <Link to="/terms-of-service">Terms of Service</Link>
          <Link to="/cookie-policy">Cookie Policy</Link>
          <Link to="/billing-policy">Subscription, Billing, Refund &amp; Cancellation</Link>
          <Link to="/acceptable-use-policy">Acceptable Use</Link>
        </nav>
        <div className="footer-bottom">
          <span>&copy; {year} SBD Solutions. All rights reserved.</span>
          <span>SBD Solutions — Technology Solutions Company</span>
        </div>
      </div>
    </footer>
  );
}
