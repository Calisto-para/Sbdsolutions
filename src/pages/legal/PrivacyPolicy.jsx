import LegalPage from "./LegalPage";

export default function PrivacyPolicy() {
  return (
    <LegalPage
      title="Privacy Policy"
      updated="12 December 2026"
      intro="This policy explains what personal information SBD Solutions collects, why we collect it, how long we keep it, who we share it with and what you can ask us to do with it. It covers our website, our platform, our AI assistant products and the chat widget our customers install on their own websites."
      summary={[
        "We collect the account and business details you give us, the content you train your assistant on, and the conversations your visitors have with it.",
        "We use that information to run the service, meter AI usage and take payment. We do not sell it.",
        "We share it only with the providers needed to deliver the service: hosting, database, email, payment, AI and WhatsApp.",
        "Nigerian data protection law applies. You can ask for access, correction, deletion, export or objection by email.",
      ]}
      sections={[
        {
          id: "who-we-are",
          heading: "Who we are and what this policy covers",
          clauses: [
            "SBD Solutions is a business operating from Nigeria. We build websites, e-commerce stores, business automation, custom software and AI builds, and we sell AI assistant products for websites and WhatsApp.",
            "This policy covers the SBD Solutions website, the customer platform behind the dashboard, the operator area, our API, and the AI chat widget that customers install on their own websites. It also covers the WhatsApp AI service we deliver on behalf of customers.",
            "This policy does not cover a website or service run by another company, even where we link to it or integrate with it. That company's own privacy notice applies to its handling of your information.",
            "You can reach us about anything in this policy at sbdiam.solutions@gmail.com. This is the address we use for privacy requests, security reports and data questions.",
          ],
        },
        {
          id: "our-role",
          heading: "Our role in the information we handle",
          clauses: [
            "For your account, your billing records and our own business records, we decide why and how the information is used. In the terms of Nigerian data protection law, we act as a data controller for that information.",
            "For the conversations between your visitors and your assistant, and for the content you upload to train it, you decide the purpose. We process that information on your instructions so the service can run. In those cases you are the controller and we act as your processor.",
            "When we act as your processor, we process conversation content only to provide the service, to keep it secure, to support you and to meet legal obligations. We do not use it for our own marketing and we do not sell it.",
            "If you are a visitor chatting with a business's assistant, that business is responsible for the conversation and for its own privacy notice. You can contact the business directly, and you can also contact us about how the platform handles your message.",
          ],
        },
        {
          id: "information-we-collect",
          heading: "Information we collect",
          paragraphs: [
            "We collect what the service needs. The categories below describe what we hold and where it comes from.",
          ],
          list: [
            {
              term: "Account details",
              description:
                "Full name, business name, email address, phone number, country, business profile and password. A password is stored only as a one-way hash, never in readable form.",
            },
            {
              term: "Business details",
              description:
                "The description of your business, the services and prices you publish, your opening hours, policies and the other information you add so an assistant can answer accurately.",
            },
            {
              term: "Website content and knowledge base",
              description:
                "Web pages you connect for synchronisation, documents you upload, questions and answers you write, and the text, images and settings you add to each assistant.",
            },
            {
              term: "Chat conversations",
              description:
                "Messages between your visitors and the assistant, messages from your support team, conversation status, timestamps, the assistant involved and the reply channel. This includes the leads a visitor chooses to share, such as a name, email address, phone number and requirement.",
            },
            {
              term: "Usage and credit records",
              description:
                "AI usage events, token counts, the recorded model cost of each reply, credits deducted, plan allowance, purchased credits and warning thresholds reached. These records let us meter a plan limit and answer a billing question.",
            },
            {
              term: "Payment references",
              description:
                "Plan, invoice, amount, currency, the exchange rate shown at checkout, payment status, refunds, receipts and the reference issued by the payment provider. Card details are handled by the payment provider and are never stored by SBD Solutions.",
            },
            {
              term: "WhatsApp service records",
              description:
                "The WhatsApp Business number connected to your account, its verification status, template submissions and their status, message delivery records and the reply counts that apply to your plan. Message content is held as conversation content.",
            },
            {
              term: "Team records",
              description:
                "For businesses that invite staff: the invited person's name, email address, role, invitation status and the conversations that person acts on.",
            },
            {
              term: "Device and log data",
              description:
                "Session records, IP-based rate-limit records, request timestamps, browser and device type, error and diagnostic logs, and a push notification device token if a user enables notifications. We use these to keep the service secure and working.",
            },
          ],
        },
        {
          id: "how-we-collect",
          heading: "How we collect information",
          clauses: [
            "You give us most of it: when you register, complete your business profile, add knowledge material, invite staff, buy a plan or write to support.",
            "Your visitors give it when they chat with your assistant, submit the contact form in the widget, or send a WhatsApp message to your business number.",
            "We collect some of it automatically when the service is used: session records, usage records, and technical logs created by our servers and by our hosting and database providers.",
            "We receive a limited amount from providers: a payment status and reference from the payment provider, delivery and template status from our WhatsApp provider, and model usage figures from the AI provider.",
            "We do not buy personal information from data brokers, and we do not run advertising or behavioural tracking on this website.",
          ],
        },
        {
          id: "why-we-use-it",
          heading: "Why we use information and our lawful bases",
          paragraphs: [
            "We use personal information for the following purposes. Where Nigerian data protection law requires a lawful basis, we rely on the basis shown.",
          ],
          list: [
            {
              term: "To create and secure your account",
              description:
                "Registration, email verification, sign-in, password reset, staff invitations and fraud prevention. Basis: performance of our agreement with you, and our legitimate interest in keeping accounts secure.",
            },
            {
              term: "To provide the service",
              description:
                "Building, training, testing and operating assistants and websites, synchronising your content, answering your visitors and passing a conversation to your team. Basis: performance of our agreement.",
            },
            {
              term: "To meter plans and credits",
              description:
                "Recording AI usage, deducting credits, applying reply limits and warning you before an allowance runs out. Unused plan credits end with the plan. Purchased credits stay. Basis: performance of our agreement.",
            },
            {
              term: "To take and record payment",
              description:
                "Raising invoices, verifying payments, activating plans, recording refunds and keeping accounting records. Basis: performance of our agreement and our legal obligations.",
            },
            {
              term: "To support you",
              description:
                "Answering your questions, investigating a fault and reviewing a reported wrong answer. Basis: performance of our agreement and our legitimate interest in a service that works.",
            },
            {
              term: "To keep the service safe",
              description:
                "Detecting abuse, spam, scraping, attacks and attempts to break plan or credit limits, and keeping logs for investigation. Basis: our legitimate interest in protecting the service, our customers and their visitors.",
            },
            {
              term: "To meet the law",
              description:
                "Keeping records we must keep, responding to a lawful request, and enforcing our terms. Basis: legal obligation and our legitimate interest in enforcing our rights.",
            },
            {
              term: "To send service notices",
              description:
                "Alerts about your plan, its end date, a failed payment, a security event or a material change to a policy. Basis: performance of our agreement and legal obligation. These notices are not marketing.",
            },
          ],
        },
        {
          id: "conversation-content",
          heading: "Conversation content and how we use it",
          clauses: [
            "Conversation content is processed to run and improve the service: to generate a reply, to show the conversation to your team, to capture a lead you asked for, to count usage against a plan and to investigate a fault or a report.",
            "We do not sell conversation content. We do not use it to build advertising profiles, and we do not publish it.",
            "We share conversation content only with the providers needed to deliver the service, as described in the sharing section below.",
            "Conversation content can contain personal information about your visitors. You must tell them that an AI assistant may answer, link to your own privacy notice where the law requires it, and collect only what your business needs.",
            "Where a conversation is resolved, the message content is purged after a retention period described below. Summary counts are kept so your history and usage figures stay correct.",
          ],
        },
        {
          id: "ai-processing",
          heading: "AI processing and OpenAI",
          clauses: [
            "When an assistant answers, the relevant part of your knowledge base and the recent conversation are sent to OpenAI's API so a reply can be generated.",
            "We send only what the answer needs. We do not send your password, your payment details or unrelated account records to the AI provider.",
            "We record the model used, the token counts and the resulting cost, so credits are deducted from actual usage rather than a fixed message count.",
            "AI replies are generated text and can be wrong. Check an answer before you rely on it. The Terms of Service explain the limits of AI output and your responsibility for what your assistant tells your customers.",
            "If the AI provider is unavailable or no key is configured, the assistant says that it cannot answer rather than inventing one.",
          ],
        },
        {
          id: "whatsapp-processing",
          heading: "WhatsApp processing",
          clauses: [
            "WhatsApp AI is delivered through Gupshup on top of the WhatsApp Business platform, with AI answers from OpenAI. SBD Solutions pays those providers and the customer pays one bundled plan price.",
            "To use WhatsApp AI, your WhatsApp Business number must be verified by Meta and connected to our provider app. We receive the number, its verification status and message delivery records from the provider.",
            "Messages sent to your business number, and the replies generated for them, pass through the provider so they can be delivered. They are also stored as conversation content in your account so your team can read and take over.",
            "We share with the provider only what is needed to deliver and verify a message. We do not sell WhatsApp message content or use it for advertising.",
            "Meta and WhatsApp handle information under their own policies. Their rules on opt-in, templates and messaging windows apply to messages sent from your number.",
          ],
        },
        {
          id: "payments",
          heading: "Payments and financial information",
          clauses: [
            "Payments are processed through Flutterwave. Card details are handled by the payment provider and are never stored by SBD Solutions.",
            "We receive a payment reference, the amount, the currency, the status and, where relevant, the exchange rate used at checkout. We store these with the invoice so your billing history is complete.",
            "We do not receive or keep your full card number, card security code or bank login details.",
            "The payment provider handles information under its own privacy notice. Its fraud checks and identity checks are its own processes.",
          ],
        },
        {
          id: "sharing",
          heading: "Who we share information with",
          paragraphs: [
            "We share personal information only with providers that are needed to deliver the service, or where the law requires it. Each provider receives only what its part of the service needs.",
          ],
          list: [
            {
              term: "Hosting and infrastructure",
              description: "Runs the application and serves the website. Receives request and log data in the normal course of hosting.",
            },
            {
              term: "Database provider",
              description: "Stores account records, content, conversations and usage records for the platform.",
            },
            {
              term: "Email provider",
              description:
                "Delivers verification, password reset, invitation, plan and notification email. Receives the recipient address and the message content.",
            },
            {
              term: "Payment provider (Flutterwave)",
              description: "Processes a payment and confirms whether it succeeded. Receives the amount, currency and a payment reference.",
            },
            {
              term: "AI provider (OpenAI)",
              description: "Generates AI replies from the knowledge and conversation context sent to its API.",
            },
            {
              term: "WhatsApp providers (Gupshup and Meta)",
              description:
                "Deliver WhatsApp messages and verify the business number, under the WhatsApp Business platform rules.",
            },
            {
              term: "Push notification provider",
              description:
                "Delivers an in-app notification to a device that has opted in. Receives a device token, not your customer records.",
            },
          ],
          paragraphsAfter: [
            "We do not sell personal information, and we do not share it with advertisers or data brokers.",
            "We may disclose information where the law requires it, where a court or regulator orders it, to protect the rights and safety of a person, to investigate fraud or abuse, or as part of a transfer of the business. In a transfer, the recipient remains bound by this policy. We tell affected account holders where we are allowed to.",
            "Our staff and operators can see account and conversation records only where their role requires it for support, security, billing or a legal obligation.",
          ],
        },
        {
          id: "transfers",
          heading: "Storage and international transfers",
          clauses: [
            "Our infrastructure and our providers may store or process information outside Nigeria. AI generation, email delivery, payment processing and WhatsApp delivery commonly involve servers in other countries.",
            "Where information is transferred out of Nigeria, we rely on the transfer rules in Nigerian data protection law and take reasonable steps to ensure the recipient protects the information, through the provider's contractual terms and security measures.",
            "Data is stored in the platform database and is isolated per business account. Access is authorised on the server for every request, so a signed-in account cannot read another business's conversations, assistants or billing records.",
          ],
        },
        {
          id: "retention",
          heading: "How long we keep information",
          paragraphs: [
            "We keep information only as long as we need it for the purpose we collected it, or as long as the law requires. The periods below describe current practice.",
          ],
          bullets: [
            "Account, business, assistant, knowledge and configuration records are kept while the account exists, so a suspended or unpaid account can be restored without losing its set-up.",
            "Conversation records and leads are kept while the account exists, so your history and usage counts stay correct. Message content in a resolved human-support conversation is purged 90 days after the conversation is resolved.",
            "Usage and credit records are kept while the account exists and for a reasonable period afterwards, because they support billing queries and dispute records.",
            "Billing and payment records are kept for as long as accounting, tax and dispute obligations require, even after a plan or account ends.",
            "Verification, password-reset and staff-invitation tokens are stored as hashes and expire after use or after their stated lifetime.",
            "Security and diagnostic logs are kept for a limited period and then deleted or overwritten, unless they are needed for an investigation.",
          ],
          paragraphsAfter: [
            "When a plan ends, your data is not deleted automatically. The account returns to an unpaid state and the data stays available for a reasonable period so you can renew, export or ask us to delete it.",
          ],
        },
        {
          id: "security",
          heading: "How we protect information",
          clauses: [
            "Passwords are hashed with bcrypt. Sessions use signed, HTTP-only cookies. Payment secrets and API keys are kept in server-side environment variables and are never sent to the browser.",
            "Access to account records is checked on the server for every request. The operator area is unlisted and returns a not-found response to anyone without an operator session.",
            "We use transport encryption, rate limiting and access controls, and we review reported security problems.",
            "No online service can promise perfect security. If we become aware of a breach that affects your personal information, we notify affected account holders and the relevant authority where the law requires it, and we take steps to contain the breach.",
            "You also have a part to play: use a strong password, keep staff access current, and tell us at once if you suspect a compromise.",
          ],
        },
        {
          id: "your-rights",
          heading: "Your rights",
          paragraphs: [
            "Nigerian data protection law applies to our handling of personal information. Subject to that law and to the exceptions in it, you may ask us to do the following.",
          ],
          list: [
            {
              term: "Access",
              description: "Tell you whether we hold personal information about you and give you a copy of it.",
            },
            {
              term: "Correction",
              description: "Correct information that is inaccurate, incomplete or out of date.",
            },
            {
              term: "Deletion",
              description: "Delete information we are not required to keep. Records kept for accounting or legal reasons are restricted to that purpose.",
            },
            {
              term: "Export",
              description: "Give you the information you provided to us in a structured, commonly used format so you can move it.",
            },
            {
              term: "Objection and restriction",
              description: "Object to processing based on our legitimate interests, or ask us to restrict processing while a question is resolved.",
            },
            {
              term: "Withdraw consent",
              description:
                "Withdraw consent for optional communications, such as push notifications, at any time from the dashboard or from your device settings.",
            },
          ],
          paragraphsAfter: [
            "To make a request, email sbdiam.solutions@gmail.com from the address on the account, or tell us the address and the account it belongs to. We may need to confirm your identity before we act, so that we do not give one person another person's information.",
            "We answer within a reasonable period and tell you if we need more time or more information. There is no fee for a normal request; where a request is clearly excessive or repetitive, we may explain why we cannot meet it in the form asked.",
            "If you are not satisfied with our answer, you may complain to the Nigeria Data Protection Commission. We would appreciate the chance to resolve the matter with you first.",
          ],
        },
        {
          id: "cookies",
          heading: "Cookies and browser storage",
          clauses: [
            "We use a small number of cookies and browser storage entries to keep you signed in, to remember your light or dark theme choice, and to keep the chat widget working between page loads.",
            "We do not use advertising cookies, tracking pixels or third-party analytics on this website.",
            "The Cookie Policy lists each cookie and storage entry we set, what it does, and how to remove it.",
          ],
        },
        {
          id: "marketing",
          heading: "Marketing communications",
          clauses: [
            "Service notices about your account, your plan, a payment, a security event or a policy change are part of the service and are sent to the address on the account.",
            "We do not add customers to a marketing list without a clear choice to receive marketing. Where you opt in, you can opt out at any time, and opting out does not stop service notices.",
            "We do not send marketing messages through a customer's own assistant or WhatsApp number.",
          ],
        },
        {
          id: "children",
          heading: "Children",
          clauses: [
            "The service is made for businesses and is not directed at children. We do not knowingly create accounts for anyone under 18.",
            "If you believe a child has given us personal information, contact us and we will remove it, unless we must keep it for a legal reason.",
          ],
        },
        {
          id: "changes",
          heading: "Changes to this policy",
          clauses: [
            "We update this policy when our handling of information changes. The \"Last updated\" date at the top changes with each revision, and the current version is always on this page.",
            "A material change that affects your rights is notified by email or in the app before it takes effect.",
            "If you do not accept a material change, you can stop using the service or ask us to delete your account, subject to the records we must keep.",
          ],
        },
      ]}
    />
  );
}
