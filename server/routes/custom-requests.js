import express from "express";
import { z } from "zod";
import { query, one } from "../db.js";
import { requireOwnerAuth } from "../auth.js";
import { activatePayment } from "../payments.js";
import { notifyAdministrators } from "../notify.js";
import {
  assistantLimitFor,
  creditBreakdown,
  currentPlan,
  oneOffTerms,
  subscriptionIsPaid,
  totalCreditAllowance,
} from "../plans.js";

const router = express.Router();
router.use(requireOwnerAuth);

const STATUSES = ["pending", "reviewing", "offer_sent", "awaiting_customer", "approved", "rejected", "completed"];

const createSchema = z.object({
  kind: z.enum(["service", "subscription"]).default("service"),
  product: z.string().trim().max(120).default(""),
  title: z.string().trim().min(3).max(160),
  contactName: z.string().trim().max(120).default(""),
  businessName: z.string().trim().max(160).default(""),
  email: z.string().trim().email().max(200),
  phone: z.string().trim().max(40).default(""),
  expectedUsage: z.string().trim().max(1000).default(""),
  requirements: z.string().trim().min(20, "Describe the requirement in at least 20 characters.").max(6000),
  websites: z.coerce.number().int().min(0).max(1000).optional(),
  whatsappNumbers: z.coerce.number().int().min(0).max(1000).optional(),
  /* Employees / support staff who will use the chatbot. The request form asks
     for it whenever the product is a website chatbot; the API keeps it
     optional so an older client (or a request created before this field
     existed) is never rejected. It is stored on the request and carried into
     the offer, where it becomes the agreed support-seat allowance. */
  employeeCount: z.coerce
    .number()
    .int("Enter the number of employees as a whole number.")
    .min(1, "Enter at least 1 employee or support staff member.")
    .max(10000, "That number is too high — enter the number you will actually use.")
    .optional(),
  budget: z.string().trim().max(120).default(""),
  billingPreference: z.string().trim().max(120).default(""),
});

const respondSchema = z.object({
  action: z.enum(["accept", "decline", "revision"]),
  note: z.string().trim().max(1000).optional().default(""),
});

const featureList = (value) =>
  String(value || "")
    .split(/[,\n]/)
    .map((line) => line.trim())
    .filter(Boolean);

const OFFER_END_SQL = `coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days')`;
const planIdForOffer = (offerId) => `custom-${String(offerId).replace(/-/g, "").slice(0, 12)}`;

/* The customer's active custom agreement, if one is in force. This is derived
   from the subscription that a verified custom-offer payment provisioned, so
   an offer that has only been sent or accepted (but not paid) never appears as
   active. One-off engagements are returned even though they have no recurring
   subscription. */
async function activeCustomOffer(userId) {
  const { subscription, plan } = await currentPlan(userId);
  const periodOpen = Boolean(subscription) && (await subscriptionIsPaid(subscription));

  /* A carrier row created for a one-off engagement has no terms of its own;
     the active engagement card below is the accurate view for those accounts. */
  if (plan?.custom && plan.custom_request_id && periodOpen && !plan.one_off_carrier) {
    const offer = await one(
      `select * from custom_offers
        where request_id = $1 and status in ('paid', 'accepted')
        order by responded_at desc nulls last, created_at desc
        limit 1`,
      [plan.custom_request_id]
    );
    const breakdown = creditBreakdown(plan, subscription);
    const benefits = Array.isArray(plan.features) ? plan.features : [];
    const terms = (await oneOffTerms(subscription)) || {};
    return {
      id: offer?.id || null,
      requestId: plan.custom_request_id,
      name: plan.name,
      description: offer?.description || "",
      status: "active",
      price: Number(plan.price),
      currency: plan.currency || "USD",
      billingPeriod: offer?.billing_period || "monthly",
      credits: plan.unlimited_credits ? null : Number(plan.credit_limit || 0),
      creditAllowance: totalCreditAllowance(plan, subscription),
      creditsUsed: Number(subscription.credits_used || 0),
      creditsRemaining: breakdown.remaining,
      purchasedCredits: breakdown.purchased,
      customerLimit: plan.message_limit,
      /* The website count is an agreed term, not the AI agent allowance. */
      websiteLimit: terms.websiteLimit ?? (offer?.website_limit == null ? null : Number(offer.website_limit)),
      assistantLimit: assistantLimitFor(plan, subscription),
      staffLimit: plan.staff_limit ?? (terms.staffLimit == null ? null : Number(terms.staffLimit)),
      carriedForwardCredits: breakdown.carriedForward,
      includedFeatures: offer?.included_features || "",
      conditions: offer?.conditions || "",
      benefits,
      activatedAt: subscription.custom_activated_at || subscription.started_at,
      expiresAt: subscription.current_period_end,
      renewsAt:
        offer?.billing_period === "one-off" ? null : subscription.current_period_end,
      zeroCost: Boolean(offer?.zero_cost),
    };
  }

  /* A recurring custom agreement that runs beside a paid standard plan. The
     standard row stays the plan pointer, so the agreement is read from its own
     offer row: its own term, credits and services. */
  const liveAgreement = await one(
    `select o.*, r.id as request_id, ${OFFER_END_SQL} as ends_at
       from custom_offers o join custom_requests r on r.id = o.request_id
      where r.user_id = $1 and o.status = 'paid' and o.billing_period <> 'one-off'
        and o.ended_at is null and o.activated_at is not null
        and ${OFFER_END_SQL} > now()
      order by ends_at desc
      limit 1`,
    [userId]
  );
  if (liveAgreement && planIdForOffer(liveAgreement.id) !== plan?.id) {
    const offerPlan = await one("select * from plans where id = $1", [planIdForOffer(liveAgreement.id)]);
    const granted = Number(liveAgreement.credits_granted ?? liveAgreement.credits ?? 0);
    const remaining = Number(liveAgreement.credits_remaining ?? granted);
    return {
      id: liveAgreement.id,
      requestId: liveAgreement.request_id,
      name: liveAgreement.name,
      description: liveAgreement.description || "",
      status: "active",
      price: Number(liveAgreement.price),
      currency: liveAgreement.currency || "USD",
      billingPeriod: liveAgreement.billing_period || "monthly",
      credits: granted,
      creditAllowance: granted,
      creditsUsed: Math.max(0, granted - remaining),
      creditsRemaining: remaining,
      purchasedCredits: Math.max(0, Number(subscription?.bonus_credits || 0)) - remaining,
      customerLimit: liveAgreement.customer_limit == null ? offerPlan?.message_limit ?? 0 : Number(liveAgreement.customer_limit),
      websiteLimit: liveAgreement.website_limit == null ? null : Number(liveAgreement.website_limit),
      assistantLimit: liveAgreement.assistant_limit ?? liveAgreement.website_limit ?? null,
      staffLimit: liveAgreement.staff_allowance == null ? null : Number(liveAgreement.staff_allowance),
      includedFeatures: liveAgreement.included_features || "",
      conditions: liveAgreement.conditions || "",
      benefits: offerPlan?.features?.length ? offerPlan.features : featureList(liveAgreement.included_features),
      activatedAt: liveAgreement.activated_at,
      expiresAt: liveAgreement.ends_at,
      renewsAt: liveAgreement.ends_at,
      zeroCost: Boolean(liveAgreement.zero_cost),
    };
  }

  /* A verified one-off offer pays for an engagement, not a subscription. The
     granted credits and allowances live on the subscription, so the dashboard
     shows the real activated agreement and the real remaining balance. */
  /* The latest paid engagement is returned whether or not its term is still
     running. An ended engagement must say "expired" on the page instead of
     disappearing or reading as active, and none of its seats or credits count
     once the term is over. */
  const oneOff = await one(
    `select o.*, r.id as request_id, (o.ended_at is null) as live
       from custom_offers o
       join custom_requests r on r.id = o.request_id
      where r.user_id = $1 and o.status = 'paid' and o.billing_period = 'one-off'
      order by o.created_at desc
      limit 1`,
    [userId]
  );
  if (!oneOff) return null;

  const live = Boolean(oneOff.live);
  const terms = subscription?.custom_offer_id === oneOff.id ? (await oneOffTerms(subscription)) || {} : {};
  const breakdown = creditBreakdown(plan, subscription);
  const granted = Math.max(0, Number(terms.creditsGranted ?? oneOff.credits ?? 0));
  /* Granted credits sit in the extra-credits bucket, so what is left of that
     bucket is what remains of the engagement credits (plus any purchased).
     Once the engagement has ended, its grant has expired with it. */
  const remainingExtra = live ? breakdown.purchasedRemaining : 0;
  const usedFromGrant = granted > 0 ? Math.max(0, Math.min(granted, granted - remainingExtra)) : 0;
  return {
    id: oneOff.id,
    requestId: oneOff.request_id,
    name: oneOff.name,
    description: oneOff.description,
    status: live ? "active" : "expired",
    price: Number(oneOff.price),
    currency: oneOff.currency || "USD",
    billingPeriod: "one-off",
    credits: granted || (oneOff.credits == null ? null : Number(oneOff.credits)),
    creditAllowance: granted || null,
    creditsUsed: granted ? usedFromGrant : null,
    creditsRemaining: granted ? remainingExtra : null,
    purchasedCredits: breakdown.purchased,
    customerLimit: oneOff.customer_limit == null ? null : Number(oneOff.customer_limit),
    websiteLimit: live
      ? terms.websiteLimit ?? (oneOff.website_limit == null ? null : Number(oneOff.website_limit))
      : 0,
    assistantLimit: live
      ? terms.assistantLimit ?? (oneOff.assistant_limit == null ? null : Number(oneOff.assistant_limit))
      : 0,
    staffLimit: live
      ? terms.staffLimit ?? (oneOff.staff_allowance == null ? null : Number(oneOff.staff_allowance))
      : 0,
    includedFeatures: oneOff.included_features || "",
    conditions: oneOff.conditions || "",
    benefits: featureList(oneOff.included_features),
    activatedAt: oneOff.activated_at || subscription?.custom_offer_activated_at || oneOff.responded_at,
    /* A one-off engagement does not renew; nothing is charged again. */
    expiresAt: oneOff.term_ends_at || subscription?.custom_offer_expires_at || null,
    expiredAt: live ? null : oneOff.term_ends_at || null,
    renewsAt: null,
    zeroCost: Boolean(oneOff.zero_cost),
  };
}

const offerView = (row) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  price: Number(row.price),
  currency: row.currency,
  billingPeriod: row.billing_period,
  credits: row.credits,
  customerLimit: row.customer_limit,
  websiteLimit: row.website_limit,
  assistantLimit: row.assistant_limit,
  staffAllowance: row.staff_allowance == null ? null : Number(row.staff_allowance),
  zeroCost: Boolean(row.zero_cost),
  includedFeatures: row.included_features,
  conditions: row.conditions,
  expiresAt: row.expires_at,
  /* A paid one-off engagement is only "Active" while its term is running. */
  status: row.ended ? "expired" : row.status,
  endedAt: row.ended ? row.term_ends_at || row.expires_at || null : null,
  createdAt: row.created_at,
});

router.get("/", async (req, res, next) => {
  try {
    const requests = await query(
      `select * from custom_requests where user_id = $1 order by updated_at desc limit 100`,
      [req.user.id]
    );
    const offers = requests.length
      ? await query(
          `select o.*,
                  (o.status = 'paid' and o.billing_period = 'one-off'
                   and o.ended_at is not null) as ended
             from custom_offers o
            where o.request_id = any($1::uuid[])
            order by o.created_at desc`,
          [requests.map((row) => row.id)]
        )
      : [];
    res.json({
      activeOffer: await activeCustomOffer(req.user.id),
      requests: requests.map((row) => ({
        id: row.id,
        title: row.title,
        kind: row.kind,
        product: row.product,
        requirements: row.requirements,
        expectedUsage: row.expected_usage,
        budget: row.budget,
        billingPreference: row.billing_preference,
        websites: row.websites,
        whatsappNumbers: row.whatsapp_numbers,
        employeeCount: row.employee_count,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        offers: offers.filter((offer) => offer.request_id === row.id).map(offerView),
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const input = createSchema.parse(req.body || {});
    const created = await one(
      `insert into custom_requests
         (user_id, kind, product, title, contact_name, business_name, email, phone, expected_usage,
          requirements, websites, whatsapp_numbers, employee_count, budget, billing_preference)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       returning *`,
      [
        req.user.id, input.kind, input.product, input.title, input.contactName, input.businessName,
        input.email, input.phone, input.expectedUsage, input.requirements,
        input.websites ?? null, input.whatsappNumbers ?? null, input.employeeCount ?? null,
        input.budget, input.billingPreference,
      ]
    );
    /* Tell the operator team at once. The request is already saved, and the
       helper never throws, so a mail or push problem cannot fail it. */
    await notifyAdministrators({
      key: `custom-request:${created.id}`,
      kind: "custom_request",
      level: "info",
      title: "New custom plan request",
      body: `${req.user.full_name || req.user.email} asked for ${created.title}.`,
      link: "/admin?tab=custom",
      emailSubject: `New custom plan request — ${created.title}`,
      emailText: [
        `${req.user.full_name || "A customer"} (${req.user.email}) submitted a custom plan request.`,
        "",
        `Title: ${created.title}`,
        `Kind: ${created.kind}`,
        `Product: ${created.product || "General"}`,
        `Budget: ${created.budget || "not stated"}`,
        "Open the operations dashboard to review it and send an offer.",
      ].join("\n"),
      pushBody: "A customer sent a custom plan request.",
      tag: `sbd-custom-request-${created.id}`,
    });

    res.status(201).json({ request: { id: created.id, status: created.status } });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the details." });
    }
    next(error);
  }
});

router.post("/:id/offers/:offerId/respond", async (req, res, next) => {
  try {
    const input = respondSchema.parse(req.body || {});
    const request = await one("select * from custom_requests where id = $1 and user_id = $2", [
      req.params.id,
      req.user.id,
    ]);
    if (!request) return res.status(404).json({ error: "Request not found." });
    const offer = await one("select * from custom_offers where id = $1 and request_id = $2", [
      req.params.offerId,
      request.id,
    ]);
    if (!offer) return res.status(404).json({ error: "Offer not found." });
    if (offer.status !== "sent") {
      return res.status(400).json({ error: "This offer can no longer be answered." });
    }
    if (offer.expires_at && new Date(offer.expires_at) < new Date()) {
      return res.status(400).json({ error: "This offer has expired." });
    }

    if (input.action === "accept") {
      const reference = `SBD-CR-${offer.id.slice(0, 8).toUpperCase()}`;
      const payment = await one(
        `insert into payments (user_id, plan_id, amount, currency, status, method, description, reference, kind)
         values ($1, 'custom', $2, $3, 'pending', 'offline', $4, $5, 'custom')
         returning *`,
        [req.user.id, Number(offer.price), offer.currency, `${offer.name} — custom offer`, reference]
      );
      await query(
        `update custom_offers
            set status = 'accepted', payment_id = $2, responded_at = now(), updated_at = now()
          where id = $1`,
        [offer.id, payment.id]
      );
      await query("update custom_requests set status = 'awaiting_customer', updated_at = now() where id = $1", [
        request.id,
      ]);

      /* A zero-cost offer is only honoured when the operator marked it so.
         The activation still goes through the same provisioning path as a
         paid invoice, so allowances are handled by one code path. */
      if (offer.zero_cost && Number(offer.price) === 0) {
        await activatePayment(payment, { method: "zero-cost-offer" });
        return res.json({
          ok: true,
          payment: { id: payment.id, reference, amount: 0, currency: payment.currency },
          message: "Offer accepted. Your custom allowances are active now — no payment is required.",
        });
      }

      return res.json({
        ok: true,
        payment: { id: payment.id, reference, amount: Number(payment.amount), currency: payment.currency },
        message: "Offer accepted. Pay the invoice from your Subscription page; the request is approved once payment is verified.",
      });
    }

    await query(
      `update custom_offers
          set status = $2, revision_note = $3, responded_at = now(), updated_at = now()
        where id = $1`,
      [offer.id, input.action === "decline" ? "declined" : "revision_requested", input.note || ""]
    );
    await query("update custom_requests set status = 'reviewing', updated_at = now() where id = $1", [request.id]);
    res.json({ ok: true, message: input.action === "decline" ? "Offer declined." : "Revision requested." });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the details." });
    }
    next(error);
  }
});

export { STATUSES };
export default router;
