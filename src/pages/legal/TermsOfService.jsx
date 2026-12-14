import LegalPage from "./LegalPage";

export default function TermsOfService() {
  return (
    <LegalPage
      title="Terms of Service"
      updated="12 December 2026"
      intro="These terms form the agreement between you and SBD Solutions for our website, our AI assistant products and our project work. They set out what we provide, what we expect from you, how payment and plans work, and what happens if something goes wrong."
      summary={[
        "These terms are the contract between your business and SBD Solutions, a business operating from Nigeria.",
        "Plans activate only after payment is verified. Plan credits are monthly; unused plan credits end with the plan, and purchased credits stay.",
        "AI answers can be wrong. You must check them before you rely on them, and you are responsible for what your assistant tells your customers.",
        "We can suspend or end an account that breaks these terms, the law or another person's rights.",
      ]}
      sections={[
        {
          id: "about-these-terms",
          heading: "About these terms",
          clauses: [
            "These Terms of Service are an agreement between SBD Solutions (\"SBD Solutions\", \"we\", \"us\", \"our\") and the person or business that uses our website, our platform or our services (\"you\", \"your\", \"customer\"). SBD Solutions is a business operating from Nigeria that provides technology services and AI assistant products.",
            "You accept these terms when you create an account, when you buy or renew a plan, when you install our chat widget on a website, when you connect a WhatsApp Business number to our service, or when you otherwise use the services. If you do not accept them, do not use the services.",
            "If you accept these terms for a business, you confirm that you have authority to bind that business. The business is then the customer, and you and the business are both responsible for keeping to these terms.",
            "These terms apply together with our Privacy Policy, Cookie Policy, Acceptable Use Policy and the Subscription, Billing, Refund and Cancellation Policy. Those documents form part of this agreement.",
            "Where a signed quotation, statement of work, custom plan schedule or other written agreement covers a specific project or a custom arrangement, that document governs the matters it covers. If it conflicts with these terms, the written document wins for that project or arrangement only.",
          ],
        },
        {
          id: "definitions",
          heading: "Definitions",
          paragraphs: [
            "These words have the following meanings in this agreement. Other terms are explained where they first appear.",
          ],
          list: [
            {
              term: "Account",
              description:
                "The business account you create on the platform, including its users, assistants, knowledge base, conversations, leads and billing records.",
            },
            {
              term: "Assistant",
              description:
                "An AI assistant that answers questions from material you supply. It may run on your website (Website AI Assistant) or on WhatsApp (WhatsApp AI).",
            },
            {
              term: "Plan",
              description:
                "A paid monthly subscription to an assistant product, with a stated price, allowance and end date.",
            },
            {
              term: "Credits",
              description:
                "The units that pay for AI work on the Website AI Assistant. Plan credits are included in a plan for one period. Purchased credits are bought separately as a pack.",
            },
            {
              term: "Custom agreement",
              description:
                "A written arrangement for custom plans, custom builds or one-off project work, with its own scope, price and end date.",
            },
          ],
        },
        {
          id: "eligibility",
          heading: "Eligibility and your account",
          clauses: [
            "You must be at least 18 years old and able to enter into a binding contract to use the services. The services are made for businesses and are not directed at children.",
            "You must give accurate registration details, keep them current, and keep the email address on the account reachable. We use that address for service notices, security messages and billing notices.",
            "You are responsible for protecting your password, any staff logins you create and any API keys or widget identifiers issued to your account. Activity carried out under those credentials is treated as your activity.",
            "One account is for one business. Staff members you invite act for your business, and you are responsible for what they do on the account. Remove access when a staff member leaves.",
            "Tell us promptly at sbdiam.solutions@gmail.com if you believe an account, password or widget identifier has been compromised, so we can help you secure it.",
          ],
        },
        {
          id: "services",
          heading: "The services we provide",
          clauses: [
            "We provide technology services: websites, e-commerce stores, business automation, custom software and AI builds. These are delivered as project work under a quotation or written agreement, and they are not included in a monthly plan.",
            "We provide AI assistant products on monthly plans: the Website AI Assistant, which answers visitors on your website, captures leads and allows your team to take over a conversation, and WhatsApp AI, which answers customers on your WhatsApp Business number.",
            "We describe the current features, allowances and prices of each product on the pricing and product pages. Those pages form part of the description of what you are buying at the time of purchase.",
            "We may improve, change or retire features as the products develop. Where a change materially reduces what a paid plan provides, we tell affected customers before their next renewal and you may cancel before it applies.",
            "Project work is scoped, quoted and accepted in writing before it begins. A project quotation states what is included, what is excluded, the price, the payment stages and the delivery assumptions. Anything not stated as included is out of scope.",
          ],
        },
        {
          id: "plans-and-credits",
          heading: "Plans, credits and usage limits",
          clauses: [
            "The Website AI Assistant is sold in US dollars on four plans. Starter is $15 per month, Professional is $35 per month, Business is $65 per month, and Enterprise is priced by written quotation. Every plan carries a monthly credit allowance, and credits are used when the AI answers.",
            "WhatsApp AI is sold in US dollars on five plans. Basic is $10 per month for 1,000 AI replies and 50 customers, Starter is $42 per month for 3,500 AI replies and 500 customers, Professional is $82 per month for 6,000 AI replies and 1,000 customers, Business is $132 per month for 11,000 AI replies and 2,000 customers, and Enterprise is priced by written quotation. The plan limit counts AI replies only.",
            "Business-initiated (outbound) WhatsApp messages are never inside a plan. They are a paid top-up, charged per message at the published rate per message, currently between 70 kobo and ₦70 depending on the message type.",
            "Unused plan credits end with the plan. Purchased credits stay.",
            "Credits that have been used are never given back, refunded or restored. Purchased credit packs stay with the account.",
            "Plan limits and reply limits are hard limits. When a limit is reached, the metered feature pauses until the plan is renewed or upgraded, or until a top-up is paid. We do not continue metered work on credit.",
            "We may set reasonable technical limits (for example on request rates, file sizes or concurrent sessions) to protect the service for all customers. We tell you where a limit affects your normal use.",
          ],
        },
        {
          id: "payment",
          heading: "Orders, pricing and payment",
          clauses: [
            "Prices are stated in US dollars. Nigerian customers may be charged in naira at the rate shown at checkout. The rate applied is recorded with the payment.",
            "Payments are processed through Flutterwave. Card details are handled by the payment provider and are never stored by SBD Solutions.",
            "An order is accepted when payment is verified. Payment activates a plan automatically, or an operator verifies it by hand. A manual verification never grants duplicate credits.",
            "You are responsible for any bank charges, currency conversion cost or provider fee that applies to your payment. These are set by your bank or the payment provider, not by us.",
            "If an amount paid does not match the invoice, we do not activate the plan. We contact you and either correct the record or return the amount.",
          ],
        },
        {
          id: "term-and-ending",
          heading: "Term, renewal and end dates",
          clauses: [
            "Every plan and every custom agreement runs to its own end date. A standard plan ends on its own renewal date. A custom agreement ends on its own agreed end date.",
            "One ending does not end the other. Each takes back only its own unused plan credits and stops only its own features.",
            "A standard plan continues for the paid period and renews when a new payment is verified for the next period. A plan does not renew silently into debt: if no payment is verified, the plan simply runs to its end date and stops.",
            "We alert customers before a plan ends and when it has ended. The operator also receives an alert, so a renewal problem can be answered by a person.",
            "When a plan or agreement ends, the service stops in full: the AI assistant, talk-to-human on the widget, the support team, seats and website sync. The account returns to an unpaid state, not to a free plan.",
            "Unused plan credits end with the plan. Purchased credits stay.",
            "The Subscription, Billing, Refund and Cancellation Policy sets out cancellation, refunds and what happens to data when a plan ends. It forms part of this agreement.",
          ],
        },
        {
          id: "your-responsibilities",
          heading: "Your responsibilities",
          clauses: [
            "You must provide the material your assistant should use and keep it accurate: your services, prices, opening hours, policies and the answers your customers ask for. An assistant can only be as accurate as the material behind it.",
            "You must have the right to use every document, image, page and text you upload or sync. You must not train an assistant on content that belongs to someone else without permission.",
            "You must tell your visitors and customers that an AI assistant may answer their messages, and give them a way to reach a person. You must publish your own privacy notice where the law requires it.",
            "You are responsible for the content of your own website, knowledge base and business claims, and for what your assistant tells your own customers.",
            "You must handle the personal information of your own customers lawfully, including any information the assistant collects for you. You are the business that decides why that information is collected.",
          ],
        },
        {
          id: "ai-output",
          heading: "AI-generated output and its limits",
          clauses: [
            "AI answers are generated and can be wrong. The model can miss context, misread a document, state an old price or produce a confident answer that is simply incorrect. This remains true when the material you supplied is accurate.",
            "You must check AI output before you rely on it. Test the assistant against your own knowledge base before it goes live, review conversations, and use human takeover for anything sensitive, unusual or valuable.",
            "AI outputs are not legal, medical, financial or other professional advice. Nothing produced by an assistant should be presented to a customer as professional advice unless you are qualified to give that advice and you take responsibility for it.",
            "You are responsible for what your assistant tells your customers. We supply a tool; you operate the business and decide what it may say.",
            "You may report a wrong or harmful answer to us. We investigate reports that point to a platform fault and correct what we can. A wrong answer caused by inaccurate or missing material is corrected by updating that material.",
          ],
        },
        {
          id: "acceptable-use",
          heading: "Acceptable use",
          paragraphs: [
            "The Acceptable Use Policy forms part of these terms. It lists what may not be done with the services, including unlawful content, spam and unsolicited bulk messaging, impersonation, scraping, reselling without agreement, and attempts to break security or the credit and plan limits.",
            "A breach of the Acceptable Use Policy is a breach of this agreement. We may warn, suspend or terminate an account as described in the suspension section below and in that policy.",
          ],
        },
        {
          id: "third-parties",
          heading: "Third-party platforms",
          clauses: [
            "WhatsApp AI is delivered through Gupshup on top of the WhatsApp Business platform, with AI answers from OpenAI. We pay those providers and you pay one bundled plan price. You never pay Gupshup, Meta or WhatsApp separately for the part of the service we provide.",
            "Each customer's WhatsApp Business number must be verified by Meta and connected to our provider app. You must own the number or be allowed to use it, and you must follow WhatsApp's and Meta's own policies, including their rules on opt-in, templates and messaging windows.",
            "Meta or our messaging provider may change, limit or withdraw a messaging capability, reject a template, or restrict a number. Those decisions are theirs, not ours. We help you respond to them but cannot overrule them.",
            "OpenAI supplies the model that generates answers. Its availability, model behaviour and rate limits are outside our control. If the AI provider is unavailable, the assistant may be unable to answer until the provider recovers.",
            "Other third parties provide hosting, database, email and payment services. Their outages affect the service, and the availability section below explains what we owe you in that situation.",
          ],
        },
        {
          id: "intellectual-property",
          heading: "Intellectual property",
          clauses: [
            "You keep ownership of your business information, your content, your conversations, your leads and your own brand material.",
            "You give us a non-exclusive, worldwide permission to store, copy, process, transmit and display your content only as needed to provide the services, to support you, to keep the service secure and to meet legal obligations. This permission ends when the content is deleted, except for copies we must keep for legal, accounting or backup purposes.",
            "We keep ownership of the platform, its software, its design, its documentation and our branding. Nothing in this agreement transfers that ownership to you. You receive a right to use the services for the term of your plan or agreement, not a right to the software itself.",
            "Ownership of project deliverables (websites, software, designs and source material) is set by the written project agreement. Where that agreement is silent, you receive a licence to use the delivered work for your business once the agreed price is paid in full, and we keep ownership of our pre-existing components, libraries and tools.",
          ],
        },
        {
          id: "confidentiality",
          heading: "Confidentiality and data protection",
          clauses: [
            "Each side may receive information that the other treats as confidential. Each side must use it only for the purposes of this agreement and protect it with reasonable care. This does not cover information that is public, that the receiving side already had lawfully, or that the law requires to be disclosed.",
            "Our Privacy Policy explains what personal information we collect, why we collect it, how long we keep it and with whom we share it. It forms part of this agreement.",
            "Where you send us personal information about your own customers, you remain responsible for having a lawful basis to collect it. We process it to run the service and for the purposes described in the Privacy Policy.",
          ],
        },
        {
          id: "availability",
          heading: "Service levels and availability",
          clauses: [
            "We use reasonable efforts to keep the services available and to fix faults within a reasonable time. We do not promise uninterrupted service, and we do not guarantee a particular uptime figure unless a written agreement states one.",
            "We may carry out maintenance, including emergency maintenance. Where maintenance is planned and likely to interrupt the service, we try to give notice and to work outside busy hours.",
            "Hosting, database, payment, AI and WhatsApp outages are outside our control. When a third-party outage stops the service, we keep you informed where we can and restore service when the provider recovers.",
            "Support is provided through the channels published on our website. Response times are not guaranteed unless a written agreement states them. Enterprise arrangements are agreed individually.",
          ],
        },
        {
          id: "suspension",
          heading: "Suspension, termination and data export",
          clauses: [
            "We may suspend or end an account if you materially breach these terms or the Acceptable Use Policy, if the account is used for unlawful activity, if payment is reversed fraudulently, if the account threatens the security or stability of the platform, or if we are required to act by law or by a provider.",
            "Where it is reasonable and safe to do so, we tell you the reason and give you a chance to fix the problem before we suspend. Serious cases, including attacks on the platform, unlawful content, spam at scale or harm to another person, may lead to immediate suspension.",
            "An operator may also deactivate an account. When a plan or agreement ends, or an operator deactivates an account, the service stops in full: the AI assistant, talk-to-human on the widget, the support team, seats and website sync. The account returns to an unpaid state, not to a free plan.",
            "You may stop using the services at any time and may cancel a plan as described in the billing policy. Cancelling a plan stops the next renewal and the plan runs to its end date.",
            "If your account is suspended or ended, you may ask us to export your content and conversation data. We provide an export in a common format within a reasonable time, unless the law prevents it or the request would expose another person's data or compromise an investigation.",
            "Clauses about intellectual property, confidentiality, payment of amounts already due, liability, governing law and any other clause that by its nature should survive will continue after this agreement ends.",
          ],
        },
        {
          id: "liability",
          heading: "Liability",
          clauses: [
            "Nothing in these terms excludes or limits our liability for fraud, for death or personal injury caused by our negligence, or for any other liability that the law does not allow us to exclude.",
            "Subject to that, we are not liable for indirect or consequential loss, loss of profit, loss of revenue, loss of anticipated savings, loss of business opportunity, loss of goodwill, or loss caused by relying on an AI-generated answer without checking it.",
            "Our total liability for all claims connected with a plan is limited to the total amount you paid us for that plan in the twelve months before the event that gave rise to the claim. For project work, the written project agreement sets the limit; where it is silent, the limit is the amount you paid for the project.",
            "We are not liable for loss caused by a third-party provider outage, by a decision of Meta or WhatsApp about a number or template, by content you supplied, or by a change you made to your own website or systems.",
            "You are responsible for claims arising from your content, your business claims, your handling of your customers' personal information, or your use of the services in breach of this agreement, and you will reimburse us for reasonable costs we incur because of them.",
          ],
        },
        {
          id: "changes",
          heading: "Changes to these terms",
          clauses: [
            "We may update these terms when the services, the law or our providers change. The current version is always on this page with a \"Last updated\" date, which changes with each revision.",
            "Material changes are notified by email or in the app before they take effect, where the change affects your rights or your obligations. Other changes take effect when the page is updated.",
            "If you do not accept a material change, you may cancel before it applies, as described in the billing policy. Continuing to use the services after the change takes effect means you accept the updated terms.",
            "Earlier versions are available on request, so you can see what you agreed to.",          ],
        },
        {
          id: "law",
          heading: "Governing law and disputes",
          clauses: [
            "These terms are governed by the laws of the Federal Republic of Nigeria.",
            "The courts of Lagos State, Nigeria, have exclusive jurisdiction over disputes arising from these terms, unless a written agreement says otherwise.",
            "Before starting proceedings, please write to sbdiam.solutions@gmail.com with the details of the problem. Most billing and service questions can be resolved quickly once we have the account email and the payment reference.",
            "If a dispute cannot be resolved by discussion, either side may bring the matter before the courts named above.",            "If any part of these terms is found to be invalid or unenforceable, that part is treated as removed and the rest continues to apply.",
          ],
        },
      ]}
    />
  );
}
