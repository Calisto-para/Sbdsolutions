import LegalPage from "./LegalPage";

export default function SubscriptionPolicy() {
  return (
    <LegalPage
      title="Subscription, Billing, Refund and Cancellation Policy"
      updated="1 December 2026"
      intro="How SBD Solutions plans are priced, paid, upgraded, cancelled and refunded, and what happens to your data at each step."
      summary={[
        "Plans are billed monthly in US Dollars and activate only after payment is verified.",
        "1,000 SBD AI credits are charged for every US$1 of actual OpenAI API cost.",
        "Upgrading adds the new plan's full allowance to your existing balance and charges only the difference.",
        "Cancelling never deletes your configuration, conversations or billing records.",
      ]}
      sections={[
        {
          id: "plans",
          heading: "Plans and what they include",
          paragraphs: [
            "The Website AI Assistant is sold on monthly plans in US Dollars. Current published plans:",
          ],
          bullets: [
            "Starter — US$15 per month: 3,000 AI credits, 1 website, up to 5 support staff.",
            "Professional — US$35 per month: 10,000 AI credits, up to 3 websites, up to 10 support staff.",
            "Business — US$65 per month: 25,000 AI credits, up to 10 websites, up to 20 support staff.",
            "Enterprise — custom price and allowances agreed in writing; support staff allowance is set per agreement.",
          ],
          paragraphsAfter: [
            "Website visitors are unlimited on every plan: only the AI credit balance limits chargeable AI usage. Registering an account does not start a paid plan. WhatsApp AI Automation is in development and its published early-access prices are informational — no WhatsApp subscription is billable today.",
          ],
        },
        {
          id: "credits",
          heading: "AI credits",
          paragraphs: [
            "Credits are the unit that pays for AI work. They are deducted from actual usage: the token counts of each request and reply are priced at the model's rates, the recorded OpenAI cost is converted at 1,000 credits per US$1, and that number is deducted. One message does not equal one credit — a short answer costs less than a long one that pulls in more context.",
            "Plan credits reset each billing period. Purchased credits are tracked separately and do not expire or reset on renewal. Unused plan credits end with the plan. Purchased credits stay. Credits already used are not returned when a plan ends.",
            "When the available balance reaches zero, billable AI replies pause until the plan is renewed, upgraded or additional credits are purchased; conversations, configuration and billing records are not deleted.",
          ],
        },
        {
          id: "payment",
          heading: "Payment and activation",
          paragraphs: [
            "Choosing a plan creates an invoice. A plan, upgrade or credit purchase activates only after the payment is verified — instantly through the card or bank checkout where an online provider is configured, or after an operator confirms a bank transfer.",
            "Prices are listed in US Dollars. At checkout the amount can be shown in your local currency using a live exchange rate; the rate used is stored with the payment record. Your bank or payment provider may apply its own conversion or processing fees.",
            "Invoices, receipts and the payment history for your account are available in the dashboard under Subscriptions. Refunds recorded against a payment are shown on the same receipt.",
          ],
        },
        {
          id: "upgrades",
          heading: "Upgrades and downgrades",
          paragraphs: [
            "Upgrading adds the full monthly allowance of the new plan to your existing credit balance — the new allowance is not a replacement for credits you already have. Used credits and purchased credits are kept.",
            "Only the difference for the days left in the current billing period is charged. The renewal date does not move. An upgrade takes effect when its payment is verified.",
            "Downgrades take effect at the next renewal rather than immediately, so the current period is delivered in full. If a lower plan has a smaller website, assistant or staff allowance, the difference applies from the renewal date; existing records are not deleted.",
            "Enterprise plans are priced per agreement. Upgrades to or from Enterprise are arranged directly with SBD Solutions.",
          ],
        },
        {
          id: "renewals",
          heading: "Renewals and failed payments",
          paragraphs: [
            "Plans renew every 30 days. Where a saved renewal method is authorised, the renewal is attempted automatically at the end of the period. If a renewal payment fails, the failure is recorded and shown on the subscription page, and the account is notified.",
            "A plan whose paid period has ended without a successful renewal stops serving chargeable AI replies, but the account, configuration, knowledge base, conversations and billing history remain available. Paying the outstanding renewal restores the service.",
          ],
        },
        {
          id: "cancel",
          heading: "Cancellation",
          paragraphs: [
            "You can cancel from the dashboard under Subscriptions. A standard cancellation takes effect at the end of the paid period: the assistant keeps working until then, and the plan does not renew.",
            "If you need the service switched off immediately, contact us and we will apply an immediate cancellation to your account.",
            "Cancellation never deletes or hides your assistant configuration, knowledge base, conversations, customer messages, leads, business settings, subscription record or billing and usage history. It only stops the cancelled service from processing new AI requests. Any active staff seats are deactivated and open support conversations return to the owner's queue.",
          ],
        },
        {
          id: "reactivation",
          heading: "Reactivation",
          paragraphs: [
            "A cancelled subscription can be reactivated from the dashboard. Reactivation restores access to the existing configuration and conversation history; nothing is duplicated or recreated. A new billing period starts when the reactivation payment is verified, and the plan's credit allowance is allocated for that period.",
          ],
        },
        {
          id: "refunds",
          heading: "Refunds",
          paragraphs: [
            "Subscription fees pay for a period of service that has already been made available, so a used period is not normally refunded. If you were charged in error, charged twice, or the service was unavailable for a sustained period because of a fault on our side, contact us and we will review it.",
            "Where a refund is agreed, it is recorded against the original payment and processed to the original payment method. Bank and provider processing times apply. Refunded amounts appear on the invoice receipt for that payment.",
            "Project work is governed by its written quotation and agreement, which sets out deposits, milestones and what happens if a project is stopped. Nothing in this policy changes those project terms.",
          ],
        },
        {
          id: "price-changes",
          heading: "Price and plan changes",
          paragraphs: [
            "Prices, allowances and plan features may change. A change to the price of a plan you are already paying for will be communicated before it applies to your next renewal, and you can cancel before then. Existing purchases and credits already allocated are not retroactively repriced.",
          ],
        },
        {
          id: "contact-billing",
          heading: "Billing questions",
          paragraphs: [
            "For an invoice, a payment that has not activated a plan, a refund or a cancellation request, contact sbdiam.solutions@gmail.com or message us on WhatsApp at +234 906 392 4288 with the account email and the payment reference.",
          ],
        },
      ]}
    />
  );
}
