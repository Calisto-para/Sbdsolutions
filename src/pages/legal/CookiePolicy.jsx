import LegalPage from "./LegalPage";

export default function CookiePolicy() {
  return (
    <LegalPage
      title="Cookie Policy"
      updated="1 December 2026"
      intro="The cookies and browser storage this website and platform actually use, and how to remove them."
      summary={[
        "One essential cookie keeps you signed in.",
        "No advertising, tracking or third-party analytics cookies.",
        "A small local preference remembers a dismissed install prompt.",
        "The chat widget keeps conversation state in your browser while you chat.",
      ]}
      sections={[
        {
          id: "what-are-cookies",
          heading: "What cookies and local storage are",
          paragraphs: [
            "A cookie is a small file a website stores in your browser. Local storage is a similar browser store that holds data without sending it with every request. Both are used to keep a site working between page loads.",
          ],
        },
        {
          id: "cookies-we-use",
          heading: "Cookies we set",
          list: [
            {
              term: "sbd_session",
              description:
                "Essential. A signed session token that keeps you signed in to the platform for up to 7 days. It is HTTP-only, SameSite=Lax, marked Secure in production, and is removed when you sign out or it expires. It contains no password or payment information.",
            },
          ],
        },
        {
          id: "browser-storage",
          heading: "Browser storage we use",
          list: [
            {
              term: "PWA install prompt preference",
              description:
                "A local timestamp records that you dismissed the install prompt, so it does not ask again for a while. It stays in your browser and is not sent to us.",
            },
            {
              term: "Chat widget state",
              description:
                "The chat widget stores the current conversation identifier in your browser so a page refresh keeps the same conversation rather than starting a new one. It is local to the website you are visiting.",
            },
            {
              term: "Service worker cache",
              description:
                "If you install the app or allow notifications, a service worker caches the app shell so it opens quickly offline. Clearing site data removes it.",
            },
          ],
        },
        {
          id: "third-parties",
          heading: "Third-party cookies",
          paragraphs: [
            "We do not set advertising, tracking or third-party analytics cookies, and we do not embed social media pixels. Pages that hand you to a payment provider (Paystack or Flutterwave) open that provider's own checkout, where its own cookies and policy apply. Google Fonts is loaded from Google's servers to render the site's typefaces and does not set a marketing cookie here.",
            "If this changes, this page and the date above will be updated before the new cookie is used.",
          ],
        },
        {
          id: "managing",
          heading: "Managing and removing cookies",
          paragraphs: [
            "You can block or delete cookies in your browser settings. Blocking the session cookie means you cannot stay signed in to the dashboard, so keep it enabled for the platform.",
            "Signing out clears the session cookie. Clearing site data for this domain removes local preferences, widget state and any cached app files.",
          ],
        },
        {
          id: "more",
          heading: "More information",
          paragraphs: [
            "How we handle the information linked to these cookies is described in the Privacy Policy. Questions can go to sbdiam.solutions@gmail.com.",
          ],
        },
      ]}
    />
  );
}
