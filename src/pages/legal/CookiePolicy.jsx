import LegalPage from "./LegalPage";

export default function CookiePolicy() {
  return (
    <LegalPage
      title="Cookie Policy"
      updated="16 December 2026"
      intro="This policy lists the cookies and browser storage that the SBD Solutions website, the customer platform and the chat widget actually set, what each one does, how long it lasts and how to remove it. It does not describe cookies we do not use."
      summary={[
        "One essential cookie keeps you signed in to the platform.",
        "Browser storage remembers your light or dark theme choice, the install prompt, your cookie banner choice and, in the chat widget, your current conversation.",
        "We do not run advertising cookies, tracking pixels or third-party analytics.",
        "You can remove everything from your browser settings, but blocking the session cookie stops you from staying signed in.",
      ]}
      sections={[
        {
          id: "scope",
          heading: "Scope of this policy",
          clauses: [
            "This policy covers the SBD Solutions website, the customer platform behind the dashboard, the customer-facing widget that our customers install on their own websites, and our offline page.",
            "It does not cover cookies set by another company's website or app, including a payment provider's checkout page. Those are covered by that company's own cookie notice.",
            "It should be read with our Privacy Policy, which explains how we handle the personal information linked to these cookies.",
          ],
        },
        {
          id: "what-they-are",
          heading: "What cookies and similar storage are",
          clauses: [
            "A cookie is a small text file that a website stores in your browser. The browser sends it back to the same site on later requests, which is how a site remembers that you are signed in.",
            "Local storage and session storage are browser stores that hold data without sending it with every request. Scripts on the page read them, which makes them suitable for preferences and for state that only the page needs.",
            "A service worker is a script that runs in the background and can cache files so the site opens quickly. Its cache is a storage area in your browser, not a cookie.",
            "Some cookies are strictly necessary: the site or the account cannot work without them. Others are preferences: they remember a choice you made. Advertising and analytics cookies are different again, and we do not use them.",
          ],
        },
        {
          id: "necessary",
          heading: "Strictly necessary cookies",
          paragraphs: ["These are required for the platform to work. They cannot be switched off without breaking sign-in."],
          list: [
            {
              term: "sbd_session",
              description:
                "Set by the platform after you sign in. A signed session token that keeps you signed in for up to 7 days. It is HTTP-only, so page scripts cannot read it, uses SameSite=Lax, is marked Secure in production, and is removed when you sign out or when it expires. It does not contain your password, card details or payment information.",
            },
          ],
        },
        {
          id: "preferences",
          heading: "Preference storage in your browser",
          paragraphs: [
            "These entries are stored in your browser only. They are not sent to us with every request, and they stay until you clear them or the code removes them.",
          ],
          list: [
            {
              term: "sbd:theme",
              description:
                "Local storage. Remembers whether you chose the light or the dark theme, so the site opens in that theme on your next visit. If you never chose, the site follows your device setting and this entry stays empty.",
            },
            {
              term: "sbd:cookie-consent:v1",
              description:
                "Local storage. Records that you accepted the cookie banner, so the banner does not appear again on this browser. It contains no tracking identifier.",
            },
            {
              term: "sbd:pwa:dismissed-at",
              description:
                "Local storage. Records when you dismissed the install prompt, so it does not ask again for about 45 days.",
            },
            {
              term: "sbd:pwa:installed",
              description:
                "Local storage. Remembers that the app was installed on this browser, so the install prompt is not shown again.",
            },
            {
              term: "sbd:push:token",
              description:
                "Local storage, and only if you enable notifications. Keeps the device token used to deliver a push notification to this browser, so a rotated token can be replaced instead of leaving a stale device.",
            },
            {
              term: "sbd:push:setup-dismissed:<account>",
              description:
                "Local storage, and only in the dashboard. Records when you dismissed the notification set-up prompt for that account, so it stays quiet for about 7 days.",
            },
          ],
        },
        {
          id: "widget",
          heading: "Chat widget storage",
          clauses: [
            "Our chat widget runs on our customers' websites. To keep a conversation together, it stores a small amount of state in your browser for that website.",
            "One entry holds a random visitor identifier so the same browser is counted as the same person and an open conversation can be reused. Another holds the identifier of the current conversation, so a page refresh does not start a new chat. A third holds a timestamp used to notice when the conversation changed in another tab.",
            "These entries belong to the widget's key for that assistant and stay local to the website you are visiting. They do not identify you by name and do not contain your messages.",
            "Older versions of the widget kept the open conversation in session storage. Where such an entry exists, the current widget reads it once so an open chat is not lost, and then stops using it.",
            "Clearing site data for that website removes these entries. A new conversation starts on your next visit.",
            "The widget keeps conversation state only. It does not create plan credits or AI replies, and it does not change a plan limit. Plan allowances come from the plan you bought. Unused plan credits end with the plan. Purchased credits stay.",
          ],
        },
        {
          id: "analytics",
          heading: "Analytics and advertising",
          clauses: [
            "We do not run third-party analytics on this website, and we do not set advertising or tracking cookies. We do not embed social media pixels or advertising remarketing tags.",
            "We do not build advertising profiles, and we do not sell information about your browsing to anyone.",
            "We do keep ordinary server and application logs to keep the service secure, to measure usage against a plan and to investigate a fault. Those records are described in the Privacy Policy. They are not used for advertising.",
            "If we ever add analytics, this policy and its date will be updated before the new cookie or script is used, and the change will be described plainly.",
          ],
        },
        {
          id: "third-parties",
          heading: "Third-party content and services",
          clauses: [
            "Fonts are loaded from Google's font service so the site uses its intended typefaces. That request goes to Google's servers, and Google's own policies apply to it. We do not use it to set a marketing cookie here.",
            "When you pay, you are passed to the payment provider's own checkout. That page runs under the provider's domain and sets its own cookies, which its cookie notice explains.",
            "If you install our app or allow notifications, a service worker caches the app shell so the site opens quickly and shows an offline page when the connection drops. Clearing site data removes the cache.",
            "Your browser or device may set its own storage for its features, such as remembering a zoom level. We do not control that storage.",
          ],
        },
        {
          id: "managing",
          heading: "Managing and removing cookies and storage",
          clauses: [
            "Every major browser lets you see, block and delete cookies and site data. The controls are usually under settings, privacy, or site data for a specific website.",
            "Blocking the session cookie means you cannot stay signed in to the dashboard. You may still browse the public pages.",
            "Signing out clears the session cookie. Clearing site data for this domain removes the theme choice, the install preference, your cookie banner choice, any push token, widget state and cached app files.",
            "Deleting the theme entry returns the site to your device setting. Deleting the install entries may make the install prompt appear again. Deleting the cookie banner entry makes the banner appear again.",
            "If you use a private or incognito window, storage is cleared when you close the window, so preferences are not remembered.",
          ],
        },
        {
          id: "effect",
          heading: "What happens if you block storage",
          clauses: [
            "Blocking strictly necessary storage prevents sign-in and prevents the dashboard from working. It does not stop you from reading our public pages.",
            "Blocking preference storage does not stop the service. You may need to choose your theme again on each visit, an install or notification prompt may repeat, and the cookie banner may appear again.",
            "Blocking widget storage on a customer's website does not stop the assistant from answering. It may mean a page refresh starts a new conversation, and the same visitor may be counted more than once for that business's plan.",
          ],
        },
        {
          id: "choices",
          heading: "Your choices",
          clauses: [
            "We show a small cookie banner on your first visit. It explains that we use only essential cookies and lets you accept that notice. Accepting stores your choice in this browser so the banner does not appear again. It does not switch on any optional cookie, because we set none.",
            "Where a choice exists, you make it directly: the theme switch in the header stores your light or dark choice, the install prompt can be dismissed, and notifications are only enabled from a button you press.",
            "You can withdraw a choice by changing the setting again or by deleting the entry in your browser. Deleting the theme entry returns the site to your device setting rather than to a fixed theme.",
            "Turning off notifications in your browser or device settings stops push delivery. The stored device token then becomes unusable, and a new one is registered only if you enable notifications again.",
            "If you use a shared device, clearing site data when you finish is the surest way to remove a stored conversation and a theme choice.",
          ],
        },
        {
          id: "retention",
          heading: "How long these entries last",
          clauses: [
            "The session cookie lasts up to 7 days from sign-in, or until you sign out, whichever comes first. A new sign-in replaces it with a fresh one.",
            "The theme choice stays until you change it or clear your browser data. It has no fixed expiry because it is a preference, not a session.",
            "The cookie banner choice stays until you clear site data. It has no fixed expiry because it only records that you accepted the notice.",
            "The install prompt entries stay until the prompt is dismissed again, the app is installed, or you clear site data. The dismissal pauses the prompt for about 45 days.",
            "The notification set-up prompt stays quiet for about 7 days per account, then may appear once more if notifications are still not enabled.",
            "Widget state stays until the conversation is closed, the widget clears it, or you clear site data for the website you were visiting.",
            "A cached app shell stays until the service worker updates it, or until you clear site data. It contains files needed to open the app, not your conversations.",
          ],
        },
        {
          id: "law-and-contact",
          heading: "The law and your questions",
          clauses: [
            "The information linked to these cookies is personal information where it can identify a person, such as a session that belongs to a signed-in account. Our handling of it is covered by the Privacy Policy and by Nigerian data protection law.",
            "Because we set no advertising or analytics cookies, we do not ask you to consent to tracking. The session cookie is needed to perform the service you asked for, and preference storage records a choice you made yourself.",
            "If you want to know what we hold about you, or want it corrected, exported or deleted, make a request under the Privacy Policy. A request about a conversation on a customer's website may need to go to that business first, because it decides why the conversation exists.",
            "If you think we have handled your information badly, tell us at sbdiam.solutions@gmail.com so we can look at it. You may also complain to the Nigeria Data Protection Commission.",
            "Questions about a specific cookie or storage entry are welcome. Tell us the browser, the page and the name of the entry if you can see it, and we will explain what it does.",
          ],
        },
        {
          id: "changes",
          heading: "Changes to this policy",
          clauses: [
            "We update this policy when the cookies or storage we use change. The \"Last updated\" date at the top changes with each revision.",
            "A material change is notified by email or in the app before it takes effect, where the change affects your choices.",
            "The Privacy Policy explains how to ask us for information about the data linked to these entries, and how to make a request about it.",
          ],
        },
      ]}
    />
  );
}
