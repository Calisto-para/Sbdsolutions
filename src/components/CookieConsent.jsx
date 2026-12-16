import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { hasCookieConsent, saveCookieConsent } from "../lib/cookieConsent";

/* A non-modal notice for the only choice the site needs: accepting that it
   uses essential cookies. It starts hidden so prerendered HTML has no banner,
   and it never renders inside the customer or operator areas. */

const HIDDEN_AREAS = ["/admin", "/dashboard"];

function isHiddenArea(pathname) {
  return HIDDEN_AREAS.some((area) => pathname === area || pathname.startsWith(`${area}/`));
}

export default function CookieConsent() {
  const { pathname } = useLocation();
  const hidden = isHiddenArea(pathname);
  const [visible, setVisible] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (hidden || dismissed) {
      setVisible(false);
      return;
    }
    setVisible(!hasCookieConsent());
  }, [hidden, dismissed, pathname]);

  if (hidden || dismissed || !visible) return null;

  const accept = () => {
    saveCookieConsent();
    setDismissed(true);
    setVisible(false);
  };

  return (
    <aside className="cookie-consent" role="region" aria-label="Cookie notice">
      <p className="cookie-consent__text">
        We use cookies only to keep people signed in and make this site work.{" "}
        <Link className="cookie-consent__link" to="/cookie-policy">
          Cookie Policy
        </Link>
      </p>
      <button type="button" className="btn btn--primary btn--sm cookie-consent__accept" onClick={accept}>
        Accept
      </button>
    </aside>
  );
}
