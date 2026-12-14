import LegalPage from "./LegalPage";

export default function AcceptableUsePolicy() {
  return (
    <LegalPage
      title="Acceptable Use Policy"
      updated="12 December 2026"
      intro="This policy sets out what may and may not be done with the SBD Solutions platform, our AI assistants, the chat widget and the WhatsApp service. It exists to protect our customers, the people who talk to their assistants, and the service itself."
      summary={[
        "Use the service lawfully, for the business you registered, and only with content you have the right to use.",
        "No spam or unsolicited bulk messaging. WhatsApp customers must follow WhatsApp's opt-in and messaging-window rules.",
        "No attempts to break security, bypass plan or credit limits, scrape the service or resell it without an agreement.",
        "A breach can lead to a warning, a suspension or termination. Used credits are not restored.",
      ]}
      sections={[
        {
          id: "purpose",
          heading: "Purpose and status of this policy",
          clauses: [
            "This policy forms part of the Terms of Service. A breach of this policy is a breach of your agreement with SBD Solutions.",
            "It applies to the account holder, every staff member invited to the account, anyone using an assistant or widget installed by a customer, and anyone who connects a WhatsApp Business number to the service.",
            "It applies to everything you do through the service: the content you upload, the material you sync from your website, the messages your assistant sends, and the way you use the dashboard, the API and the widget.",
            "Where this policy and a written custom agreement differ, the written agreement governs the matters it covers, but it cannot authorise unlawful use.",
          ],
        },
        {
          id: "lawful-use",
          heading: "Lawful use",
          clauses: [
            "You must use the service only for lawful purposes, and only in the country or countries where you are allowed to operate.",
            "You must not use the service for fraud, money laundering, terrorist financing, the sale of illegal goods or services, the distribution of stolen data, or any activity that breaks Nigerian law or the law that applies to your business.",
            "You must not use the service to help someone else break the law, and you must not ignore a lawful instruction from a regulator or a court that applies to your use.",
            "You must hold the rights and permissions your business needs to operate, including any licence required for a regulated activity.",
          ],
        },
        {
          id: "prohibited-content",
          heading: "Prohibited content",
          paragraphs: ["You must not upload, sync, train an assistant on, or send any of the following:"],
          bullets: [
            "Content that is unlawful in Nigeria or in the place where it is received.",
            "Content that is hateful, or that promotes violence, cruelty or discrimination against a person or group.",
            "Sexual content involving minors, or any content that sexualises a child.",
            "Content that harasses, threatens, bullies or defames a person or business.",
            "Content that infringes copyright, a trade mark, a trade secret, a privacy right or another person's confidential information.",
            "Malware, spyware, ransomware, phishing material or code designed to damage a device or steal credentials.",
            "Content that impersonates a real person, a government body, a regulator or another business in a way intended to deceive.",
            "Deliberately false claims about a product, a price, a certification or a result, including claims designed to mislead a customer into a purchase.",
            "Personal information you have no lawful basis to collect, and sensitive information the platform is not designed to hold, such as health records, government identifiers or full payment card numbers.",
          ],
        },
        {
          id: "prohibited-activity",
          heading: "Prohibited activity",
          paragraphs: ["You must not do any of the following while using the service:"],
          bullets: [
            "Send spam or unsolicited bulk messages, or message people who have not asked to hear from your business.",
            "Present an assistant as a human being when a reasonable person would be misled, or remove a disclosure that a message is automated where the law or the platform requires one.",
            "Scrape, crawl or copy the platform, another customer's content, or data you are not authorised to access.",
            "Resell, white-label, sublicense or expose the service, its API or its outputs as your own product without a written agreement with SBD Solutions.",
            "Attempt to access another customer's account, assistants, conversations, leads, usage records or billing records.",
            "Probe, scan or test the security of the platform, or attempt to bypass authentication, rate limits, credit balances, reply limits or plan allowances.",
            "Interfere with the service, including denial-of-service activity, overloading the API, or introducing code that disrupts it.",
            "Reverse-engineer the service, extract model behaviour at scale, or use the service to build a competing dataset or a competing assistant.",
            "Use the service to send messages from a number you do not own or are not allowed to use.",
            "Circumvent a suspension, create a new account to avoid a restriction, or help someone else do so.",
          ],
        },
        {
          id: "whatsapp",
          heading: "WhatsApp-specific rules",
          clauses: [
            "WhatsApp AI is delivered through Gupshup on top of the WhatsApp Business platform. You must follow WhatsApp's and Meta's own policies in addition to this policy.",
            "You must own your WhatsApp Business number, or be allowed to use it, and the number must be verified by Meta and connected to our provider app.",
            "You must obtain valid opt-in before you send a business-initiated (outbound) message to a person, and you must be able to show that opt-in if it is challenged.",
            "You must respect WhatsApp's messaging windows and template rules. A business-initiated message may need an approved template, and a free-form reply is generally allowed only inside the customer service window.",
            "You must stop messaging a person who asks you to stop, and you must keep your opt-out records.",
            "The plan limit counts AI replies only. Business-initiated messages are never inside a plan: they are a paid top-up, charged per message at the published rate per message, currently between 70 kobo and ₦70 depending on message type.",
            "You must not use WhatsApp AI to send unsolicited bulk messages, to run a messaging list you did not build with consent, or to send the same promotional message to a purchased contact list.",
            "Meta may reject a template, restrict a number or change a rule. You are responsible for the content you submit and for keeping your messaging compliant.",
          ],
        },
        {
          id: "ai-rules",
          heading: "AI-specific rules",
          clauses: [
            "AI answers can be wrong. You must review and test your assistant before it answers real customers, and you must correct material that is inaccurate.",
            "You must tell your visitors and customers that an AI assistant may answer their messages, and give them a way to reach a person.",
            "You must not use an assistant to give regulated legal, medical, financial or similar professional advice as if it were professional advice, unless you are qualified to give that advice and you accept responsibility for it.",
            "You must not use the assistant to make an automated decision that materially affects a person's rights, such as a credit, employment, insurance or housing decision, without human review and a lawful basis.",
            "You must not attempt to extract another business's knowledge base, prompts or conversation content through the assistant, or use the assistant to attack another system.",
          ],
        },
        {
          id: "limits",
          heading: "Security, credits and plan limits",
          clauses: [
            "Plan limits and reply limits are hard limits. They are part of the service, not a suggestion, and you must not try to get around them.",
            "You must not use several accounts, several numbers or several assistants to obtain more allowance than your plan or agreement provides.",
            "You must not share a widget identifier, API key or login in a way that lets an unauthorised person use your allowance or read your conversations.",
            "You must keep your credentials secure, and you must tell us promptly if one is exposed so we can act.",
            "You must not use the service to store or transmit information you are not allowed to hold, and you must not use it as a backup for material you cannot afford to lose without keeping your own copy.",
          ],
        },
        {
          id: "customer-obligations",
          heading: "Your obligations to your own customers",
          clauses: [
            "You must give your visitors and customers accurate information about your business, your prices and your policies, and keep your knowledge base up to date.",
            "You must publish your own privacy notice where the law requires it, and tell people what your assistant does with their messages.",
            "You must handle a request from your own customer about their personal information, and pass on a request that needs our help.",
            "You must respond to a request for a human, and take over a conversation that needs judgement.",
            "You must only invite staff who are authorised to act for your business, and remove their access when they leave.",
            "You must comply with the marketing, consumer protection and privacy laws that apply to your business and to the people you message.",
          ],
        },
        {
          id: "restricted",
          heading: "Uses that need written approval",
          paragraphs: [
            "Some uses carry more risk, so please talk to us before you start. We may approve them with conditions, or decline them.",
          ],
          bullets: [
            "Any use involving the personal information of children or vulnerable people.",
            "Any use in a regulated industry where specific rules apply to customer communications, such as financial services, healthcare, insurance or employment.",
            "High-volume messaging or traffic well beyond the published plan allowances.",
            "Integration with another system that writes data back into the platform automatically.",
            "Use of the assistant as the only channel for a complaint, a cancellation or a legal notice.",
            "Use of the assistant in a way that could cause physical harm if an answer is wrong.",
          ],
        },
        {
          id: "reporting",
          heading: "Reporting abuse",
          clauses: [
            "If you believe an SBD Solutions assistant, widget, account or WhatsApp number is being used to break this policy, report it to sbdiam.solutions@gmail.com.",
            "Include what you can: the website address or number, the assistant name, what happened, when it happened and any message or screenshot. Do not send more personal information than the report needs.",
            "We review reports and act on those that fall within this policy. We may not be able to tell you the outcome, because we also have to protect the privacy of the account involved.",
            "If your own account has been compromised, tell us at once so we can help you secure it and limit the damage.",
          ],
        },
        {
          id: "enforcement",
          heading: "What happens when this policy is breached",
          paragraphs: [
            "We decide what action fits the breach. We take the least severe step that protects the service and the people affected, unless the risk requires immediate action.",
          ],
          list: [
            {
              term: "Warning",
              description:
                "For a first, limited or quickly corrected breach, we explain what is wrong and ask you to fix it within a stated time. If you fix it, the account continues.",
            },
            {
              term: "Content removal and feature pause",
              description:
                "We may remove content, pause an assistant, stop website sync or block a WhatsApp number or template while a matter is reviewed.",
            },
            {
              term: "Suspension",
              description:
                "For a serious or repeated breach, we suspend the account. The service stops in full: the AI assistant, talk-to-human on the widget, the support team, seats and website sync. The account returns to an unpaid state, not to a free plan. Unused plan credits end with the plan. Purchased credits stay.",
            },
            {
              term: "Termination",
              description:
                "For an unlawful use, an attack on the platform, harm to another person or a breach that is not corrected, we may end the agreement. We tell you the reason where we are allowed to, and we explain how to ask for an export of the data we are not required to keep.",
            },
            {
              term: "Reporting to authorities",
              description:
                "Where the law requires it, or where a person's safety is at risk, we may report the matter to the police or a regulator, and we may keep the records needed for that report.",
            },
          ],
          paragraphsAfter: [
            "We do not refund a period that has already been used because an account was suspended for a breach, and we do not restore credits that were used.",
          ],
        },
        {
          id: "appeals",
          heading: "Review and appeals",
          clauses: [
            "If you believe we acted on a mistake, write to sbdiam.solutions@gmail.com with the account email and the details. We review the decision and reply with the outcome.",
            "A review does not pause a suspension where the risk is ongoing, but we try to complete it promptly.",
            "Nothing in this section limits your right to use the dispute process in the Terms of Service or to complain to a regulator.",
          ],
        },
      ]}
    />
  );
}
