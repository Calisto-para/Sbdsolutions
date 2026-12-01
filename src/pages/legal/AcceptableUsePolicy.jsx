import LegalPage from "./LegalPage";

export default function AcceptableUsePolicy() {
  return (
    <LegalPage
      title="Acceptable Use Policy"
      updated="1 December 2026"
      intro="What may and may not be done with the SBD Solutions platform, its AI assistants and its chat widget."
      summary={[
        "Use the platform lawfully and only for the business you registered.",
        "Do not use assistants to deceive, harass or mislead people.",
        "Do not attempt to access another customer's data or break platform security.",
        "Accounts that breach this policy can be suspended.",
      ]}
      sections={[
        {
          id: "purpose",
          heading: "Purpose of this policy",
          paragraphs: [
            "This policy protects SBD Solutions, its customers and the people who talk to customer assistants. It applies to account holders, their staff members and anyone using an assistant or widget installed by a customer. It forms part of the Terms of Service.",
          ],
        },
        {
          id: "prohibited",
          heading: "Prohibited activities",
          paragraphs: ["The following are not allowed:"],
          bullets: [
            "Unlawful activity, including fraud, money laundering, the sale of illegal goods or services, and content that breaks Nigerian law or the law that applies to you.",
            "Using an assistant to impersonate a real person, a government body or another business in a way that is intended to deceive.",
            "Harassment, threats, hate speech, sexual content involving minors, or content that incites violence.",
            "Misleading claims about what the assistant is: it must not be presented as a human being, and customers must be able to tell that they are talking to an automated system.",
            "Spam, unsolicited bulk messaging, or using the widget to send messages to people who have not contacted the business.",
            "Collecting sensitive personal information (such as health records, government identifiers or payment card numbers) through a chat conversation, where the platform is not designed to store it.",
            "Giving regulated legal, medical, financial or similar professional advice through an assistant unless you are qualified to do so and accept responsibility for it.",
            "Uploading or syncing content you do not have the right to use, including another business's copyrighted material or private data.",
            "Attempting to access another customer's account, conversations, assistants, leads or billing records.",
            "Probing, scanning or testing the platform's security, or attempting to bypass rate limits, authentication, credit allowances or plan limits.",
            "Introducing malware, running denial-of-service activity, scraping the platform, or otherwise interfering with its operation.",
            "Reselling or white-labelling the platform, or exposing its APIs, without a written agreement with SBD Solutions.",
            "Using the platform to build a competing dataset, to extract the model's behaviour at scale, or to reverse-engineer the service.",
          ],
        },
        {
          id: "restricted",
          heading: "Restricted uses that need written approval",
          paragraphs: ["Talk to us before using the platform for:"],
          bullets: [
            "Anything involving personal data of children or vulnerable people.",
            "Financial, insurance, employment or housing decisions that materially affect a person's rights.",
            "High-volume messaging or traffic well beyond the published plan allowances.",
            "Integration with another system that will write data back into the platform automatically.",
            "Any use in a regulated industry where specific rules apply to customer communications.",
          ],
        },
        {
          id: "customer-obligations",
          heading: "Customer obligations",
          bullets: [
            "Tell your visitors and customers that an AI assistant may answer their messages, and link to your own privacy notice.",
            "Keep the knowledge you train the assistant on accurate, and correct anything that could mislead a customer.",
            "Respond to human support requests and take over conversations that need a person.",
            "Keep your account, staff logins and widget keys secure, and tell us if a key is exposed.",
            "Only invite staff members who are authorised to act for your business, and remove their access when they leave.",
            "Comply with the privacy and marketing laws that apply to your business and to the people you message.",
          ],
        },
        {
          id: "enforcement",
          heading: "Enforcement",
          paragraphs: [
            "Where we believe this policy has been breached, we may remove content, pause an assistant, suspend the account or close it. Where it is reasonable and safe to do so, we will tell you what happened and give you an opportunity to fix it. Serious breaches — unlawful content, attacks on the platform, or harm to another customer — may lead to immediate suspension.",
            "Suspension does not transfer ownership of your data. Where an account is closed for a breach, we will explain how to retrieve information we are not required to keep.",
          ],
        },
        {
          id: "reporting",
          heading: "Reporting abuse",
          paragraphs: [
            "Report misuse of an SBD Solutions assistant, widget or account to sbdiam.solutions@gmail.com with the website address, the assistant name and what happened. We review reports and act on those that fall within this policy.",
          ],
        },
      ]}
    />
  );
}
