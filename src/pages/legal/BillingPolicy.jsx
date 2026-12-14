import LegalPage from "./LegalPage";

export default function BillingPolicy() {
  return (
    <LegalPage
      title="Subscription, Billing, Refund and Cancellation Policy"
      updated="12 December 2026"
      intro="This policy explains how our plans are priced, paid, renewed, upgraded, cancelled and refunded, how credits and plan limits work, and what happens to your service and your data when a plan or a custom agreement ends. It replaces our earlier subscription, billing, refund and cancellation pages."
      summary={[
        "Plans are priced in US dollars and activate only after payment is verified through Flutterwave.",
        "Unused plan credits end with the plan. Purchased credits stay.",
        "A cancellation stops the next renewal and the plan runs to its end date. The current period is not refunded part-way through.",
        "When a plan ends, the service stops in full and the account returns to an unpaid state, not to a free plan.",
      ]}
      sections={[
        {
          id: "scope",
          heading: "Scope of this policy",
          clauses: [
            "This policy forms part of the Terms of Service. It covers the Website AI Assistant plans, the WhatsApp AI plans, purchased credit packs, custom plans and the billing parts of one-off project work.",
            "It replaces our earlier subscription policy and any separate billing, refund or cancellation page. Where an older page said something different about the same subject, this page governs.",
            "Where a signed quotation or custom agreement sets its own price, payment stages, end date or refund terms, that document governs the arrangement it covers.",
            "Prices, allowances and plan features are published on our pricing and product pages. Those pages show the current offer at the time you buy.",
          ],
        },
        {
          id: "website-plans",
          heading: "Website AI Assistant plans",
          paragraphs: [
            "The Website AI Assistant is sold in US dollars on four plans. Each carries a monthly credit allowance, and credits are used when the AI answers.",
          ],
          list: [
            {
              term: "Starter — $15 per month",
              description:
                "A monthly credit allowance for a single business website, with the plan allowance stated on the pricing page. Suitable for a steady flow of visitor questions.",
            },
            {
              term: "Professional — $35 per month",
              description:
                "A larger monthly credit allowance and a higher website and staff allowance, for a growing team that answers customer questions every day.",
            },
            {
              term: "Business — $65 per month",
              description:
                "The largest standard monthly credit allowance, with the highest website and staff allowance, for a multi-site or high-volume operation.",
            },
            {
              term: "Enterprise — custom",
              description:
                "Priced by written quotation, with a custom credit allowance and custom terms. No plan access is given until the quotation is accepted and its payment is verified.",
            },
          ],
          paragraphsAfter: [
            "A credit allowance is a limit for one plan period, not a stored balance that grows when you do not use it. Credits are deducted as the AI answers, so a short reply costs less than a long one.",
          ],
        },
        {
          id: "whatsapp-plans",
          heading: "WhatsApp AI plans",
          paragraphs: [
            "WhatsApp AI is sold in US dollars on five plans. The plan limit counts AI replies only. The customer allowance is the number of distinct customers the plan is intended to serve.",
          ],
          list: [
            { term: "Basic — $10 per month", description: "1,000 AI replies and 50 customers." },
            { term: "Starter — $42 per month", description: "3,500 AI replies and 500 customers." },
            { term: "Professional — $82 per month", description: "6,000 AI replies and 1,000 customers." },
            { term: "Business — $132 per month", description: "11,000 AI replies and 2,000 customers." },
            { term: "Enterprise — custom", description: "Priced by written quotation, with a custom reply and customer allowance." },
          ],
          paragraphsAfter: [
            "Business-initiated (outbound) messages are never inside a plan. They are a paid top-up, charged per message at the published rate per message, currently between 70 kobo and ₦70 depending on the message type. A top-up is charged on top of the plan price and does not increase the AI reply allowance.",
            "WhatsApp AI is delivered through Gupshup on top of the WhatsApp Business platform, with AI answers from OpenAI. We pay those providers and you pay one bundled plan price. You never pay Gupshup, Meta or WhatsApp separately for the part of the service we provide.",
            "Your WhatsApp Business number must be verified by Meta and connected to our provider app before the service can answer. Verification is a condition of the service, not part of the fee.",
          ],
        },
        {
          id: "currency",
          heading: "Currency and what the price includes",
          clauses: [
            "Prices are stated in US dollars. Nigerian customers may be charged in naira at the rate shown at checkout. The rate applied is recorded with the payment so the amount can be checked later.",
            "The plan price covers the service we describe for that plan, including the provider costs we bundle into it for AI and WhatsApp delivery.",
            "Your bank, card issuer or payment provider may add its own conversion or processing fee. Those charges are set by them and are not part of our price.",
            "Where a tax, levy or regulatory charge applies to a payment and must be collected, it is shown at checkout or on the invoice before you pay.",
            "We do not add a charge for a feature that is described as included in a plan you have already paid for.",
          ],
        },
        {
          id: "payment",
          heading: "Payment and activation",
          clauses: [
            "Payments go through Flutterwave. Card details are handled by the payment provider and are never stored by SBD Solutions.",
            "Choosing a plan creates an invoice. Payment activates a plan automatically, or an operator verifies it by hand. A manual verification never grants duplicate credits.",
            "An account gets no plan access until payment is verified. Registering an account does not start a paid plan, and a pending payment does not either.",
            "If the amount received does not match the invoice, the plan is not activated. We contact you and either correct the record or return the amount.",
            "A payment reference is issued for every payment. Keep it: it is the fastest way for us to find a payment and answer a question about it.",
            "Invoices and receipts are available in the dashboard, and a refund we record appears against the payment it belongs to.",
          ],
        },
        {
          id: "credits",
          heading: "How credits work",
          clauses: [
            "Credits are the unit that pays for AI work on the Website AI Assistant. Usage is measured from the actual recorded cost of each AI request and converted into credits at a published rate, so one message does not equal one credit.",
            "Plan credits are the allowance included in a plan for one period. Purchased credits are bought separately as a pack and are tracked apart from the plan allowance.",
            "Unused plan credits end with the plan. Purchased credits stay.",
            "Credits that have been used are never given back, refunded or restored. Purchased credit packs stay with the account.",
            "When a plan ends, we take back only that plan's unused credits. Credits that were used are not restored, and purchased credits are not touched.",
            "When the available balance reaches zero, metered AI replies pause until the plan is renewed or upgraded, or until a top-up is paid. Conversations, configuration, knowledge and billing records are not deleted because a balance reached zero.",
            "Usage and credit movements are recorded as they happen, so a balance can be checked against your plan and your history.",
          ],
        },
        {
          id: "renewal",
          heading: "Renewal and end dates",
          clauses: [
            "Every plan and every custom agreement runs to its own end date. A standard plan ends on its own renewal date. A custom agreement ends on its own agreed end date.",
            "One ending does not end the other. Each takes back only its own unused plan credits and stops only its own features.",
            "A plan renews when a payment for the next period is verified. We do not treat a plan as renewed because a renewal was attempted; only a verified payment renews it.",
            "If a renewal payment fails, the failure is recorded and shown on your subscription page, and we notify you. The plan then runs to its end date and stops.",
            "We alert customers before a plan ends and when it has ended. The operator also receives an alert, so a renewal problem can be answered by a person.",
            "A custom agreement does not renew by itself. It ends on its agreed end date unless a new written agreement is accepted and its payment verified.",
          ],
        },
        {
          id: "plan-ending",
          heading: "What happens when a plan or agreement ends",
          clauses: [
            "When a plan or agreement ends, or an operator deactivates an account, the service stops in full: the AI assistant, talk-to-human on the widget, the support team, seats and website sync.",
            "The account returns to an unpaid state, not to a free plan. It does not keep a limited version of the service.",
            "One ending does not end the other. If you hold a website plan and a WhatsApp plan, or a plan and a custom agreement, each ends on its own date and takes back only its own unused plan credits.",
            "Your configuration, knowledge base, conversations, leads and billing history stay available to you in the dashboard after the service stops, so you can renew, export or ask us to delete them.",
            "Renewing after the service has stopped restores the plan for the new period and gives that period's allowance. It does not restore credits used in an earlier period.",
            "Data is kept and then deleted as described in the Privacy Policy. We do not delete an account automatically just because a plan ended.",
          ],
        },
        {
          id: "upgrades",
          heading: "Upgrades and downgrades",
          clauses: [
            "An upgrade takes effect when its payment is verified. The new plan's allowance applies for the new period, and the renewal date follows the verified payment.",
            "Only the difference for the remaining days of the current period is charged where the platform calculates a part-period upgrade. The amount is shown before you pay.",
            "A downgrade takes effect at the next renewal, so the current period is delivered in full. If the lower plan has a smaller website, assistant, reply or staff allowance, the smaller allowance applies from the renewal date. Existing records are not deleted because of a downgrade.",
            "Moving to or from Enterprise is arranged with us directly, because the allowance and terms are agreed in writing.",
            "An upgrade does not restore used credits, and it does not extend purchased credits.",
          ],
        },
        {
          id: "credit-packs",
          heading: "Purchased credit packs",
          clauses: [
            "A credit pack is bought on top of a plan. It is added to the account and used after the plan allowance is used up, or as your usage requires.",
            "Purchased credits stay with the account. They are not reset, removed or taken back at renewal, and they do not end when a plan ends.",
            "Purchased credits are not transferable to another account and have no cash value. They are not a deposit and are not refundable once used.",
            "If a credit purchase is charged twice or fails to arrive, contact us with the payment reference and we correct it.",
          ],
        },
        {
          id: "custom",
          heading: "Custom plans and project work",
          clauses: [
            "Custom plans and one-off engagements are quoted separately. A quotation states the scope, the price, the payment stages and the end date of the arrangement.",
            "An account gets no plan access until payment is verified. A quotation is not an activation.",
            "Project work is governed by its written quotation and agreement, which sets out deposits, milestones and what happens if a project is paused or stopped. Nothing in this policy changes those project terms.",
            "Where a custom agreement includes a monthly element, that element runs to the end date stated in the agreement and does not convert into a standard plan when it ends.",
          ],
        },
        {
          id: "cancellation",
          heading: "Cancellation",
          clauses: [
            "You can cancel a standard plan from the dashboard under subscriptions. A cancellation stops the next renewal and the plan runs to its end date.",
            "The current period is not refunded part-way through, and used credits are not refundable. Unused plan credits end with the plan. Purchased credits stay.",
            "If you need the service switched off immediately, write to us and we apply an immediate cancellation to your account. Immediate cancellation ends the service at once and does not create a refund for the remaining days.",
            "A custom agreement is cancelled under its own written terms. Tell us in writing before its end date if you do not want it to continue where the agreement allows renewal.",
            "Cancelling a plan does not delete your account, configuration, knowledge base, conversations, leads or billing records. It stops the service from processing new AI requests when the plan reaches its end date.",
            "Cancelling one plan does not cancel another plan or a custom agreement, because each arrangement runs on its own end date.",
            "To cancel a WhatsApp plan, tell us before the renewal date. The number stays verified, but the service stops answering when the plan ends.",
          ],
        },
        {
          id: "refunds",
          heading: "Refunds",
          clauses: [
            "A subscription fee pays for a period of service that has already been made available. A period that has been used is not normally refundable, and used credits are never refunded or restored.",
            "A current period is not refunded part-way through, including where you stop using the service, cancel early or ask for an immediate stop.",
            "We correct our own mistakes. If you were charged twice for the same invoice, charged an amount that does not match what you agreed, charged after a cancellation had already taken effect, or charged for a plan that never activated, we correct it and refund the amount after checking the record.",
            "Where a sustained fault on our side made the service unavailable for a material part of a paid period, tell us and we review it. A remedy may be an extension, a credit or a refund, depending on what happened.",
            "A refund is recorded against the original payment and is processed to the original payment method through the payment provider. Bank and provider processing times apply, and we cannot speed them up.",
            "Refunded amounts appear against the invoice receipt for that payment, so the record matches your bank statement.",
            "Each request is reviewed case by case. The operator may grant goodwill credit at its discretion. A goodwill credit is not a refund of the period and does not set a precedent for another request.",
            "Nothing in this section removes a right you have under Nigerian consumer protection law that cannot lawfully be excluded.",
          ],
        },
        {
          id: "disputes",
          heading: "Failed, duplicate and disputed charges",
          clauses: [
            "If a payment fails but your bank shows a debit, the charge is usually pending. Send us the payment reference and we check it with the provider.",
            "If a duplicate charge is confirmed, we refund the duplicate. A duplicate payment does not create a second allowance or a duplicate set of credits.",
            "If you believe a charge is wrong, contact us before you ask your bank or card issuer to reverse it. Most matters are settled from the payment reference alone.",
            "A chargeback or reversal is handled between you, your bank and the payment provider under the provider's dispute process. We provide the invoice, the payment record and the activation evidence to the provider.",
            "While a chargeback is open, we may suspend the plan it relates to. If the dispute is resolved in your favour, the plan is restored; if it is resolved against you, the amount remains due.",
            "A reversed payment that was used to activate a plan does not give a free period. We may recover the value of the service delivered, or end the plan.",
          ],
        },
        {
          id: "price-changes",
          heading: "Price and plan changes",
          clauses: [
            "Prices, allowances and plan features may change. The current offer is always shown on the pricing and product pages.",
            "A change to the price of a plan you already pay for is communicated before it applies to your next renewal, and you may cancel before it takes effect.",
            "A change to a plan allowance applies from the renewal that follows the change. Credits already allocated for a period are not repriced.",
            "Purchased credits already bought are not repriced, removed or expired because a plan price changed.",
            "If we withdraw a plan, existing customers are told before their next renewal and may move to another published plan or cancel.",
          ],
        },
        {
          id: "records",
          heading: "Notices, records and questions",
          clauses: [
            "We send billing notices to the email address on the account, and show them in the dashboard. Keep that address reachable; a notice about a failed payment or an end date is a service notice, not marketing.",
            "Invoices, receipts, credit movements and payment references are kept as described in the Privacy Policy, so a question about an old payment can still be answered.",
            "For an invoice, a payment that has not activated a plan, a refund, a duplicate charge or a cancellation request, write to sbdiam.solutions@gmail.com with the account email and the payment reference.",
            "If your question is about what a plan includes, read the pricing page and the Terms of Service first. If the answer is still unclear, ask us before you pay.",
            "This policy is updated as the plans and payment process change. The \"Last updated\" date at the top changes with each revision, and a material change is notified by email or in the app before it takes effect.",
          ],
        },
      ]}
    />
  );
}
