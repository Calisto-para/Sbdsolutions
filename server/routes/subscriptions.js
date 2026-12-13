import express from "express";
import { z } from "zod";
import { query, one } from "../db.js";
import { requireAuth, requireOwnerAuth } from "../auth.js";
import { env } from "../env.js";
import {
  creditBreakdown,
  currentPlan,
  subscriptionEntitlement,
  subscriptionIsPaid,
  subscriptionSummary,
} from "../plans.js";
import {
  activatePayment,
  checkProviderPayment,
  initializeOnlinePayment,
  saveRenewalAuthorization,
  newReference,
  onlineEnabled,
  onlineProvider,
  paymentConfig,
  paymentMethodsConfigured,
  paymentView,
  providerSaysPaid,
  repairPaidPayment,
  verifyOnlinePayment,
} from "../payments.js";
import { quoteInCurrency, publicRates } from "../fx.js";
import { contactAddress } from "../mail-check.js";
import { COUNTRIES, PAYMENT_CURRENCIES, currencyForCountry, findCountry, formatMoney } from "../../shared/currencies.js";
import {
  SERVICE_WEBSITE_AI,
  SERVICE_WHATSAPP_AI,
  cancelService,
  cancelServiceImmediately,
  reactivateService,
  isServiceBlocked,
  blockedServices,
} from "../cancellation.js";

const router = express.Router();

async function paymentsFor(userId) {
  const rows = await query(
    `select id, plan_id, target_plan_id, kind, credit_amount, proration, amount, currency,
            base_amount_usd, base_currency, country,
            payment_currency, local_amount, fx_rate, fx_captured_at, fx_source,
            provider, provider_reference, status, method, description, reference, note,
            rejected_reason, verified_at, created_at
       from payments
      where user_id = $1
      order by created_at desc
      limit 50`,
    [userId]
  );
  return rows.map(paymentView);
}

/* Extra credit packs are configured by an operator. Nothing is purchasable
   until at least one active pack exists — the platform never invents a price
   or a quantity. */
async function activeCreditPackages() {
  const rows = await query(
    `select id, name, credits, price, currency, sort_order
       from credit_packages
      where active = true
      order by sort_order asc, credits asc`
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    credits: Number(row.credits),
    price: Number(row.price),
    currency: row.currency || "USD",
  }));
}

/* Transparent mid-cycle upgrade maths.
   - the unused part of the current plan is credited back at the daily rate
   - the difference to the higher plan is charged once
   - the billing date does not move
   - consumed usage and purchased credits are never reset */
export function upgradeQuote({ currentPlan, newPlan, periodStart, periodEnd, now = new Date() }) {
  const monthMs = 30 * 24 * 60 * 60 * 1000;
  const end = new Date(periodEnd || now.getTime() + monthMs);
  /* The unused part is measured against the period the customer actually
     bought, not a fixed 30 days, so a short engagement is not credited as if a
     whole month were left. A period that has already ended has nothing unused
     left and pays the full new price. */
  const rawStart = periodStart ? new Date(periodStart) : null;
  let periodMs = rawStart ? end.getTime() - rawStart.getTime() : monthMs;
  if (!(periodMs > 0) || periodMs > monthMs) periodMs = monthMs;
  const remainingMs = Math.max(0, Math.min(periodMs, end.getTime() - now.getTime()));
  const remainingDays = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
  const fraction = remainingMs / periodMs;
  const round = (value) => Math.round(value * 100) / 100;
  const unusedValue = round(Number(currentPlan?.price || 0) * fraction);
  const amountDue = Math.max(0, round(Number(newPlan?.price || 0) - unusedValue));
  return {
    fromPlanId: currentPlan?.id || "",
    toPlanId: newPlan?.id || "",
    remainingDays,
    unusedValue,
    amountDue,
    periodEnd: end.toISOString(),
    policy:
      "You pay only the difference for the days left in this billing period. Your renewal date stays the same, and your used credits and purchased credits are kept.",
  };
}

/* Country and currency options, plus when the current rates were captured.
   No account is needed: the pricing page uses this to explain conversion. */
router.get("/currencies", async (req, res, next) => {
  try {
    res.json({
      baseCurrency: "USD",
      countries: COUNTRIES,
      currencies: Object.values(PAYMENT_CURRENCIES),
      rates: await publicRates(),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/", requireOwnerAuth, async (req, res, next) => {
  try {
    const [summary, plans, payments] = await Promise.all([
      subscriptionSummary(req.user.id),
      query("select * from plans where custom = false and channel_type = 'website' order by sort_order asc"),
      paymentsFor(req.user.id),
    ]);

    res.json({
      ...summary,
      creditPackages: await activeCreditPackages(),
      upgradePolicy:
        "Upgrading charges only the difference for the days left in your current billing period. Your renewal date does not change, and used or purchased credits are kept.",
      plans: plans.map((plan) => ({
        id: plan.id,
        name: plan.name,
        price: Number(plan.price),
        currency: plan.currency,
        assistantLimit: plan.assistant_limit,
        features: Array.isArray(plan.features) ? plan.features : [],
        custom: Boolean(plan.custom),
        billingNote: plan.billing_note || "",
      })),
      payments,
      paymentConfig: paymentConfig(),
    });
  } catch (error) {
    next(error);
  }
});

/* Choosing a plan creates an invoice. It does not change the plan — that waits
   until the money is verified. */
router.post("/", requireOwnerAuth, async (req, res, next) => {
  try {
    const input = z
      .object({
        planId: z.string().trim().min(2).max(40),
        country: z.string().trim().max(2).optional().default(""),
        currency: z.string().trim().max(3).optional().default(""),
      })
      .parse(req.body);
    const { planId } = input;
    const country = findCountry(input.country);
    const paymentCurrency = input.currency
      ? input.currency.toUpperCase()
      : currencyForCountry(country?.code);
    const plan = await one("select * from plans where id = $1", [planId]);
    if (!plan || plan.channel_type !== "website") {
      return res.status(404).json({ error: "That plan does not exist." });
    }
    if (plan.custom) {
      return res.status(400).json({
        error:
          "Enterprise is priced per agreement. Message us on WhatsApp (+234 906 392 4288) and we will set up monthly or agreed billing with you.",
        code: "CUSTOM_PLAN",
      });
    }
    if (!paymentMethodsConfigured()) {
      return res.status(503).json({
        error:
          "Payments are not set up yet. Message us on WhatsApp (+234 906 392 4288) and we will take your payment and activate the plan.",
        code: "PAYMENT_NOT_CONFIGURED",
      });
    }

    const { subscription } = await currentPlan(req.user.id);
    /* "Already on this plan" is only true while the paid period is running.
       Once it has ended the same plan must be purchasable again — otherwise an
       expired customer cannot renew the plan they are on, which is exactly
       when they need to. */
    if (
      subscription.plan_id === plan.id &&
      (await subscriptionIsPaid(subscription)) &&
      !subscription.cancel_at_period_end
    ) {
      return res.status(400).json({ error: `You are already on the ${plan.name} plan.` });
    }

    /* The price list is in USD. Convert it to the currency this customer will
       actually be charged, with a live rate captured now. */
    const quote = await quoteInCurrency(plan.price, paymentCurrency);

    /* One open invoice per plan, so double-clicking does not create duplicates. */
    const open = await one(
      `select * from payments
        where user_id = $1 and plan_id = $2 and status = 'pending'
        order by created_at desc
        limit 1`,
      [req.user.id, plan.id]
    );

    /* Show the plan price to the customer. The underlying cost is kept
       internal only — customers never see the $3/$10/$25 token cost. */
    const customerAmount = Number(plan.price);
    const underlyingCost = plan.underlying_cost ? Number(plan.underlying_cost) : null;
    const description = `${plan.name} plan — USD ${customerAmount.toFixed(2)} per month`;
    const reference = newReference();

    const payment = open
      ? await one(
          `update payments
              set country = $2,
                  payment_currency = $3,
                  local_amount = $4,
                  fx_rate = $5,
                  fx_captured_at = $6,
                  fx_source = $7,
                  reference = case when payment_currency <> $3 or local_amount is distinct from $4 then $8 else reference end,
                  base_amount_usd = coalesce(base_amount_usd, amount),
                  base_currency = 'USD'
            where id = $1
            returning *`,
          [
            open.id,
            country?.code || "",
            quote.currency,
            quote.localAmount,
            quote.rate,
            quote.capturedAt,
            quote.source,
            reference,
          ]
        )
      : await one(
          `insert into payments
             (user_id, plan_id, amount, currency, base_amount_usd, base_currency, country,
              payment_currency, local_amount, fx_rate, fx_captured_at, fx_source,
              status, method, description, reference, charged_amount, token_limit, underlying_cost, provider)
           values ($1, $2, $3, 'USD', $3, 'USD', $4, $5, $6, $7, $8, $9,
                   'pending', $10, $11, $12, $13, $14, $15, $16)
           returning *`,
          [
            req.user.id,
            plan.id,
            customerAmount,
            country?.code || "",
            quote.currency,
            quote.localAmount,
            quote.rate,
            quote.capturedAt,
            quote.source,
            onlineEnabled() ? onlineProvider() : "transfer",
            description,
            reference,
            customerAmount,
            plan.token_limit,
            underlyingCost,
            onlineEnabled() ? onlineProvider() : "",
          ]
        );

    let authorizationUrl = "";
    let onlineError = "";

    if (onlineEnabled()) {
      try {
        const init = await initializeOnlinePayment({
          email: req.user.email,
          payment,
          plan,
          callbackUrl: `${env.appUrl}/dashboard?tab=subscriptions&payment=${payment.id}`,
        });
        authorizationUrl = init.authorizationUrl;
      } catch (error) {
        console.error(`[payments] ${onlineProvider()} initialize failed:`, error.message);
        onlineError = /currency/i.test(error.message || "")
          ? `Your ${onlineProvider()} account is not enabled to charge ${quote.currency}. Use the bank transfer details below, or pay in USD. (${error.message})`
          : error.message;
      }
    }

    const checkout = {
      planId: plan.id,
      planName: plan.name,
      baseAmountUsd: quote.baseAmountUsd,
      baseCurrency: "USD",
      country: country?.code || "",
      countryName: country?.name || "",
      paymentCurrency: quote.currency,
      localAmount: quote.localAmount,
      fxRate: quote.rate,
      fxCapturedAt: quote.capturedAt,
      fxSource: quote.source,
      fxStale: quote.stale,
      local: quote.currency !== "USD",
      methods: paymentConfig(),
    };

    res.status(201).json({
      payment: paymentView(payment),
      checkout,
      paymentConfig: paymentConfig(),
      authorizationUrl,
      onlineError,
      message: authorizationUrl
        ? `Invoice ${payment.reference} created. Pay ${formatMoney(quote.localAmount, quote.currency)} (USD ${customerAmount.toFixed(2)}) to activate the ${plan.name} plan — online payments are confirmed instantly.`
        : paymentConfig().bank
          ? `Invoice ${payment.reference} created. Pay ${formatMoney(quote.localAmount, quote.currency)} (USD ${customerAmount.toFixed(2)}) by bank transfer and submit your reference; the SBD team verifies it and your plan activates.`
          : `Invoice ${payment.reference} created, but the online payment page could not be opened${onlineError ? ` (${onlineError})` : ""}. Message us on WhatsApp (+234 906 392 4288) and we will take your payment and activate the plan.`,
      ...(await subscriptionSummary(req.user.id)),
    });
  } catch (error) {
    next(error);
  }
});

/* Instant confirmation for an online payment: ask the provider, then activate. */
router.post("/payments/:id/verify", requireOwnerAuth, async (req, res, next) => {
  try {
    const payment = await one("select * from payments where id = $1 and user_id = $2", [
      req.params.id,
      req.user.id,
    ]);
    if (!payment) return res.status(404).json({ error: "Payment not found." });
    if (payment.status === "paid") {
      /* The invoice can already be paid while the account still shows the old
         plan (a verification that never finished applying). Re-apply it, so the
         customer sees what they paid for instead of "already verified". */
      const repair = await repairPaidPayment(payment, { method: payment.method || "transfer" });
      return res.json({
        ...(await subscriptionSummary(req.user.id)),
        payments: await paymentsFor(req.user.id),
        message: repair.applied
          ? "Payment received — your plan is active now."
          : "This payment is already verified and your plan is up to date.",
      });
    }
    if (!onlineEnabled()) {
      return res.status(400).json({
        error: "Online confirmation is not available. Submit your transfer reference and the team will verify it.",
        code: "NO_ONLINE_VERIFICATION",
      });
    }

    const provider = onlineProvider();
    const data = await verifyOnlinePayment(payment);
    const paid = providerSaysPaid(data);
    if (!paid) {
      return res.status(400).json({
        error: "The payment has not been completed yet. Finish the payment and try again.",
        code: "PAYMENT_NOT_COMPLETED",
      });
    }

    /* Reference, currency and amount must all match the invoice shown to the
       customer. A mismatch never activates a plan. */
    const check = checkProviderPayment(payment, data);
    if (!check.ok) {
      console.error(`[payments] verification refused for ${payment.reference}: ${check.code}`);
      return res.status(400).json({ error: check.error, code: check.code });
    }

    const providerReference = String(data.providerReference || data.reference || payment.reference);
    /* One provider transaction can only pay one invoice. */
    const used = await one(
      "select id, reference from payments where provider = $1 and provider_reference = $2 and id <> $3 limit 1",
      [provider, providerReference, payment.id]
    );
    if (used) {
      console.error(`[payments] provider reference ${providerReference} already paid invoice ${used.reference}`);
      return res.status(409).json({
        error: `That ${provider} payment has already been used for another invoice (${used.reference}). Nothing was activated; the SBD team will reconcile it.`,
        code: "PAYMENT_ALREADY_USED",
      });
    }

    await query(
      `update payments
          set provider = $3,
              provider_reference = $2,
              currency = coalesce(nullif(currency, ''), 'USD')
        where id = $1`,
      [payment.id, providerReference, provider]
    );
    await activatePayment({ ...payment, status: payment.status }, { method: provider });
    await saveRenewalAuthorization(req.user.id, provider, data.authorizationCode || "");
    res.json({
      ...(await subscriptionSummary(req.user.id)),
      payments: await paymentsFor(req.user.id),
      message: `Payment received — your plan is active now.`,
    });
  } catch (error) {
    console.error("[payments] verify failed:", error.message);
    res.status(502).json({
      error: "We could not confirm that payment with the provider just now. Try again in a minute.",
      code: "VERIFY_FAILED",
    });
  }
});

/* Bank transfer: the customer submits the reference they used. */
router.post("/payments/:id/submit", requireOwnerAuth, async (req, res, next) => {
  try {
    const { note } = z.object({ note: z.string().trim().min(3, "Enter the transfer reference.").max(300) }).parse(req.body);
    const payment = await one("select * from payments where id = $1 and user_id = $2", [
      req.params.id,
      req.user.id,
    ]);
    if (!payment) return res.status(404).json({ error: "Payment not found." });
    if (payment.status === "paid") {
      return res.json({ ...(await subscriptionSummary(req.user.id)), payments: await paymentsFor(req.user.id), message: "This payment is already verified." });
    }

    const updated = await one(
      `update payments
          set note = $2, method = 'transfer', status = 'pending', rejected_reason = ''
        where id = $1
        returning *`,
      [payment.id, note]
    );

    res.json({
      payment: paymentView(updated),
      payments: await paymentsFor(req.user.id),
      message:
        "Reference received. The SBD team checks it and verifies the payment — your plan activates as soon as it is confirmed.",
    });
  } catch (error) {
    next(error);
  }
});

/* ---------- Renew Now ----------
   A voluntary early renewal: a fresh monthly period and allowance, starting
   when the verified payment completes. Purchased credits are kept. */

function nextPeriodDates(now = new Date()) {
  const start = new Date(now);
  const end = new Date(start.getTime() + 30 * 24 * 60 * 60 * 1000);
  return { start: start.toISOString(), end: end.toISOString() };
}

router.get("/renew-quote", requireOwnerAuth, async (req, res, next) => {
  try {
    const { subscription, plan } = await currentPlan(req.user.id);
    if (!plan) return res.status(404).json({ error: "No plan found for this account." });
    if (plan.custom) {
      return res.status(400).json({
        error: "Your Enterprise plan is renewed by agreement. Message the team and we will arrange it.",
        code: "CUSTOM_PLAN",
      });
    }
    const credits = creditBreakdown(plan, subscription);
    const period = nextPeriodDates();
    res.json({
      plan: { id: plan.id, name: plan.name, price: Number(plan.price), currency: plan.currency || "USD" },
      monthlyCredits: plan.unlimited_credits ? null : Number(plan.credit_limit || 0),
      purchasedCredits: credits.purchased,
      currentPeriodEnd: subscription.current_period_end,
      newPeriodStart: period.start,
      newPeriodEnd: period.end,
      autoRenew: Boolean(subscription.auto_renew),
      policy:
        "Renew Now starts a new 30-day billing period and resets the monthly AI credits to your plan allowance when the payment is verified. Purchased credits are never reset.",
    });
  } catch (error) {
    next(error);
  }
});

router.post("/renew", requireOwnerAuth, async (req, res, next) => {
  try {
    const { subscription, plan } = await currentPlan(req.user.id);
    if (!plan) return res.status(404).json({ error: "No plan found for this account." });
    if (plan.custom) {
      return res.status(400).json({
        error: "Your Enterprise plan is renewed by agreement. Message the team and we will arrange it.",
        code: "CUSTOM_PLAN",
      });
    }
    if (!paymentMethodsConfigured()) {
      return res.status(503).json({
        error: "Payments are not set up yet. Message us on WhatsApp (+234 906 392 4288) and we will renew your plan manually.",
        code: "PAYMENT_NOT_CONFIGURED",
      });
    }

    /* One open renewal invoice per plan: a double click cannot create two
       charges, and the provider sees one reference for one renewal. */
    const open = await one(
      `select * from payments
        where user_id = $1 and plan_id = $2 and kind = 'plan' and status = 'pending'
        order by created_at desc limit 1`,
      [req.user.id, plan.id]
    );

    const amount = Number(plan.price);
    const description = `${plan.name} plan renewal — USD ${amount.toFixed(2)} for a new 30-day period`;
    const payment = open
      ? await one(
          `update payments set description = $2, amount = $3, charged_amount = $3, base_amount_usd = $3
            where id = $1 returning *`,
          [open.id, description, amount]
        )
      : await one(
          `insert into payments
             (user_id, plan_id, kind, amount, currency, base_amount_usd, base_currency,
              status, method, description, reference, charged_amount, token_limit, underlying_cost, provider)
           values ($1, $2, 'plan', $3, 'USD', $3, 'USD', 'pending', $4, $5, $6, $3, $7, $8, $9)
           returning *`,
          [
            req.user.id,
            plan.id,
            amount,
            onlineEnabled() ? onlineProvider() : "transfer",
            description,
            newReference(),
            plan.token_limit,
            plan.underlying_cost ? Number(plan.underlying_cost) : null,
            onlineEnabled() ? onlineProvider() : "",
          ]
        );

    let authorizationUrl = "";
    let onlineError = "";
    if (onlineEnabled()) {
      try {
        const init = await initializeOnlinePayment({
          email: req.user.email,
          payment,
          plan,
          callbackUrl: `${env.appUrl}/dashboard?tab=usage&payment=${payment.id}&renew=1`,
        });
        authorizationUrl = init.authorizationUrl;
      } catch (error) {
        console.error(`[payments] renewal initialize failed:`, error.message);
        onlineError = error.message;
      }
    }

    const period = nextPeriodDates();
    res.status(201).json({
      payment: paymentView(payment),
      plan: { id: plan.id, name: plan.name, price: amount, currency: plan.currency || "USD" },
      monthlyCredits: plan.unlimited_credits ? null : Number(plan.credit_limit || 0),
      purchasedCredits: creditBreakdown(plan, subscription).purchased,
      newPeriodStart: period.start,
      newPeriodEnd: period.end,
      authorizationUrl,
      onlineError,
      message: authorizationUrl
        ? `Renewal ready. Pay to start the new ${plan.name} period — it activates when the payment is verified.`
        : `Renewal invoice ${payment.reference} created. The new period starts when the team verifies your payment.`,
    });
  } catch (error) {
    next(error);
  }
});

/* ---------- optional automatic monthly renewal ---------- */

router.patch("/auto-renew", requireOwnerAuth, async (req, res, next) => {
  try {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body || {});
    const { subscription, plan } = await currentPlan(req.user.id);
    if (enabled) {
      if (plan?.custom) {
        return res.status(400).json({
          error: "Automatic renewal for an Enterprise plan is handled by agreement. Message the team.",
          code: "CUSTOM_PLAN",
        });
      }
      if (!subscription.renewal_authorization) {
        return res.status(400).json({
          error:
            "Automatic renewal needs an authorised saved card. Make a successful card payment first — the platform stores only the payment provider's authorisation token, never card details.",
          code: "NO_SAVED_METHOD",
        });
      }
      if (!onlineEnabled()) {
        return res.status(400).json({
          error: "Automatic renewal needs the online payment provider to be configured. Message the team to renew manually.",
          code: "AUTO_RENEW_UNAVAILABLE",
        });
      }
    }

    await query(
      `update subscriptions
          set auto_renew = $2, renewal_last_error = '', updated_at = now()
        where user_id = $1`,
      [req.user.id, enabled]
    );
    const summary = await subscriptionSummary(req.user.id);
    res.json({
      ...summary,
      message: enabled
        ? "Automatic renewal is on. Your saved card is charged when the period ends and credits are allocated only after the payment is verified. You can turn it off at any time."
        : "Automatic renewal is off. You will not be charged automatically.",
    });
  } catch (error) {
    next(error);
  }
});

router.post("/cancel", requireOwnerAuth, async (req, res, next) => {
  try {
    const { subscription, plan } = await currentPlan(req.user.id);
    if (!plan) return res.status(404).json({ error: "No plan found for this account." });

    const body = z
      .object({
        mode: z.enum(["end_of_period", "immediately"]).optional(),
      })
      .parse(req.body || {});

    const mode = body.mode || "end_of_period";

    /* Determine which services to cancel. Website AI is the primary service for
       standard plans. WhatsApp AI is a separate product with its own billing.
       Both are preserved when canceled — only the service is blocked from
       processing new requests. */
    const servicesToCancel = [];

    /* Website AI is always available as a service for website chatbot plans */
    if (plan.id !== "enterprise") {
      servicesToCancel.push(SERVICE_WEBSITE_AI);
    }

    if (mode === "immediately") {
      /* Option B: cancel immediately — block the service right now. */
      for (const service of servicesToCancel) {
        await cancelServiceImmediately(req.user.id, service, { notify: true });
      }
    } else {
      /* Option A: cancel at end of period — keep service active until expiry. */
      for (const service of servicesToCancel) {
        await cancelService(req.user.id, service, { notify: true });
      }
    }

    /* Mark the subscription as canceled at period end for billing purposes.
       For immediate cancellation this is already done by cancelServiceImmediately. */
    if (mode === "end_of_period") {
      await query(
        `update subscriptions
            set cancel_at_period_end = true, status = 'canceled', updated_at = now()
          where user_id = $1`,
        [req.user.id]
      );
    }

    const summary = await subscriptionSummary(req.user.id);
    const blocked = await blockedServices(req.user.id);
    const until = new Date(summary.currentPeriodEnd).toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
    res.json({
      ...summary,
      payments: await paymentsFor(req.user.id),
      blockedServices: blocked,
      message:
        mode === "immediately"
          ? `Your ${summary.plan?.name || "current"} plan is cancelled immediately. AI replies have stopped and no further renewal will be charged. Your account, AI configuration, conversations and billing records are preserved. You can reactivate at any time from your dashboard.`
          : `Your ${summary.plan?.name || "current"} plan is cancelled. AI replies continue until ${until}, then stop automatically, and no further renewal will be charged. Your account, AI configuration, conversations and billing records are preserved. You can reactivate at any time from your dashboard.`,
    });
  } catch (error) {
    next(error);
  }
});

/* Reactivate a canceled AI service. Preserves existing configuration and
   conversation history. Does not duplicate credits or recreate configurations. */
router.post("/reactivate", requireOwnerAuth, async (req, res, next) => {
  try {
    const { service } = z
      .object({
        service: z.enum([SERVICE_WEBSITE_AI, SERVICE_WHATSAPP_AI]),
      })
      .parse(req.body || {});

    const { subscription, plan } = await currentPlan(req.user.id);
    if (!plan) return res.status(404).json({ error: "No plan found for this account." });

    /* Only allow reactivation if the plan supports this service */
    if (service === SERVICE_WEBSITE_AI && plan.id === "enterprise") {
      return res.status(400).json({ error: "Enterprise plans use a custom arrangement. Contact us to reactivate." });
    }

    /* Self-service reactivation only re-opens a cancellation the customer made
       during a period they already paid for. It must never undo an
       administrative suspension, and it must never invent a new paid period:
       once the paid period has ended, access comes back through payment.
       Either way the hired configuration, knowledge and history are kept. */
    const periodOpen = await subscriptionIsPaid(subscription);
    if (subscription.status !== "canceled") {
      return res.status(409).json({
        error:
          subscription.status === "active"
            ? "This subscription is not cancelled, so there is nothing to reactivate."
            : `This subscription is ${subscription.status === "past_due" ? "past due" : subscription.status}. A new verified payment is required to restore AI access. Your configuration, knowledge base and conversations are preserved.`,
        code: "PAYMENT_REQUIRED",
      });
    }
    if (!periodOpen) {
      const ended = new Date(subscription.current_period_end).toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
      });
      return res.status(409).json({
        error: `Your paid period ended on ${ended}, so AI access cannot simply be switched back on. Choose a plan and complete payment to restore it. Your assistant, configuration, knowledge base and conversations are all preserved.`,
        code: "PAYMENT_REQUIRED",
      });
    }

    await reactivateService(req.user.id, service, { notify: true });

    /* Clear cancel_at_period_end if this is the first service being reactivated */
    const blocked = await blockedServices(req.user.id);
    if (blocked.length === 0) {
      await query(
        `update subscriptions
            set cancel_at_period_end = false, status = 'active', updated_at = now()
          where user_id = $1`,
        [req.user.id]
      );
    }

    const summary = await subscriptionSummary(req.user.id);
    const access = await subscriptionEntitlement(req.user.id, service);
    res.json({
      ...summary,
      blockedServices: await blockedServices(req.user.id),
      aiAccess: access.ok === true,
      message: access.ok
        ? `Your ${service === SERVICE_WEBSITE_AI ? "Website AI Assistant" : "WhatsApp AI Automation"} is reactivated until ${new Date(summary.currentPeriodEnd).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}. Your existing AI configuration, knowledge base and conversation history are preserved.`
        : access.message,
    });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Invalid request." });
    }
    next(error);
  }
});

/* ---------- upgrades ---------- */

async function paymentCurrencyFor(input) {
  const country = findCountry(input.country);
  const currency = input.currency
    ? input.currency.toUpperCase()
    : currencyForCountry(country?.code);
  return { country, currency };
}

router.get("/upgrade-quote", requireOwnerAuth, async (req, res, next) => {
  try {
    const planId = z.string().trim().min(2).max(40).parse(String(req.query.planId || ""));
    const { country, currency } = await paymentCurrencyFor({
      country: String(req.query.country || ""),
      currency: String(req.query.currency || ""),
    });
    const [{ subscription, plan }, target] = await Promise.all([
      currentPlan(req.user.id),
      one("select * from plans where id = $1", [planId]),
    ]);
    if (!target || target.channel_type !== "website") {
      return res.status(404).json({ error: "That plan does not exist." });
    }
    if (target.custom) {
      return res.status(400).json({ error: "Enterprise is priced per agreement. Contact us to arrange an upgrade.", code: "CUSTOM_PLAN" });
    }
    if (Number(target.price) <= Number(plan?.price || 0)) {
      return res.status(400).json({ error: "Choose a higher plan to upgrade. Downgrades take effect at renewal.", code: "NOT_AN_UPGRADE" });
    }

    const quote = upgradeQuote({
      currentPlan: plan,
      newPlan: target,
      periodStart: subscription.period_start_at,
      periodEnd: subscription.current_period_end,
    });
    const fx = await quoteInCurrency(quote.amountDue, currency);
    res.json({
      current: { id: plan?.id, name: plan?.name, price: Number(plan?.price || 0) },
      target: { id: target.id, name: target.name, price: Number(target.price), currency: target.currency },
      quote,
      paymentCurrency: fx.currency,
      localAmount: fx.localAmount,
      fxRate: fx.rate,
      country: country?.code || "",
      credits: (() => {
        const now = creditBreakdown(plan, subscription);
        return {
          used: now.used,
          currentAllowance: now.planAllowance,
          purchased: now.purchased,
          allowance:
            target.unlimited_credits || target.credit_limit == null
              ? null
              : Number(target.credit_limit),
          /* Approved rule: an upgrade adds the new plan's full allowance to
             the existing balance. Unused monthly credits carry forward and the
             new plan's allowance is added on top. */
          monthlyRemaining: now.monthlyRemaining,
          purchasedRemaining: now.purchasedRemaining,
        };
      })(),
    });
  } catch (error) {
    next(error);
  }
});

/* Creates one invoice for the prorated difference. Nothing changes until the
   payment is verified by the provider or the operator. */
router.post("/upgrade", requireOwnerAuth, async (req, res, next) => {
  try {
    const input = z
      .object({
        planId: z.string().trim().min(2).max(40),
        country: z.string().trim().max(2).optional().default(""),
        currency: z.string().trim().max(3).optional().default(""),
      })
      .parse(req.body);

    const { country, currency } = await paymentCurrencyFor(input);
    const [{ subscription, plan }, target] = await Promise.all([
      currentPlan(req.user.id),
      one("select * from plans where id = $1", [input.planId]),
    ]);
    if (!target || target.channel_type !== "website") {
      return res.status(404).json({ error: "That plan does not exist." });
    }
    if (target.custom) {
      return res.status(400).json({ error: "Enterprise is priced per agreement. Contact us to arrange an upgrade.", code: "CUSTOM_PLAN" });
    }
    if (Number(target.price) <= Number(plan?.price || 0)) {
      return res.status(400).json({ error: "Choose a higher plan to upgrade. Downgrades take effect at renewal.", code: "NOT_AN_UPGRADE" });
    }
    if (!paymentMethodsConfigured()) {
      return res.status(503).json({
        error: "Payments are not set up yet. Message us on WhatsApp (+234 906 392 4288) and we will arrange the upgrade.",
        code: "PAYMENT_NOT_CONFIGURED",
      });
    }

    const quote = upgradeQuote({
      currentPlan: plan,
      newPlan: target,
      periodStart: subscription.period_start_at,
      periodEnd: subscription.current_period_end,
    });
    if (!(quote.amountDue > 0)) {
      return res.status(400).json({ error: "There is nothing to charge for this upgrade. Contact support and we will apply it.", code: "NOTHING_DUE" });
    }
    const fx = await quoteInCurrency(quote.amountDue, currency);

    const description =
      quote.remainingDays > 0
        ? `Upgrade from ${plan?.name || "your plan"} to ${target.name} — prorated for ${quote.remainingDays} day(s) remaining`
        : `${target.name} plan — USD ${Number(target.price).toFixed(2)} for a new 30-day period (the previous period had ended)`;
    const reference = newReference();

    /* One open upgrade invoice per target plan: a double click cannot create
       two charges. */
    const open = await one(
      `select * from payments
        where user_id = $1 and target_plan_id = $2 and kind = 'upgrade' and status = 'pending'
        order by created_at desc limit 1`,
      [req.user.id, target.id]
    );

    const payment = open
      ? await one(
          `update payments
              set amount = $2, base_amount_usd = $2, currency = 'USD',
                  country = $3, payment_currency = $4, local_amount = $5,
                  fx_rate = $6, fx_captured_at = $7, fx_source = $8,
                  proration = $9::jsonb, description = $10,
                  reference = case when payment_currency <> $4 or local_amount is distinct from $5 then $11 else reference end
            where id = $1
            returning *`,
          [
            open.id,
            quote.amountDue,
            country?.code || "",
            fx.currency,
            fx.localAmount,
            fx.rate,
            fx.capturedAt,
            fx.source,
            JSON.stringify(quote),
            description,
            reference,
          ]
        )
      : await one(
          `insert into payments
             (user_id, plan_id, target_plan_id, kind, amount, currency, base_amount_usd,
              base_currency, country, payment_currency, local_amount, fx_rate, fx_captured_at,
              fx_source, status, method, description, reference, charged_amount, proration, provider)
           values ($1, $2, $2, 'upgrade', $3, 'USD', $3, 'USD', $4, $5, $6, $7, $8, $9,
                   'pending', $10, $11, $12, $3, $13::jsonb, $14)
           returning *`,
          [
            req.user.id,
            target.id,
            quote.amountDue,
            country?.code || "",
            fx.currency,
            fx.localAmount,
            fx.rate,
            fx.capturedAt,
            fx.source,
            onlineEnabled() ? onlineProvider() : "transfer",
            description,
            reference,
            JSON.stringify(quote),
            onlineEnabled() ? onlineProvider() : "",
          ]
        );

    let authorizationUrl = "";
    let onlineError = "";
    if (onlineEnabled()) {
      try {
        const init = await initializeOnlinePayment({
          email: req.user.email,
          payment,
          plan: target,
          callbackUrl: `${env.appUrl}/dashboard?tab=usage&payment=${payment.id}`,
        });
        authorizationUrl = init.authorizationUrl;
      } catch (error) {
        console.error(`[payments] upgrade initialize failed:`, error.message);
        onlineError = error.message;
      }
    }

    res.status(201).json({
      payment: paymentView(payment),
      quote,
      authorizationUrl,
      onlineError,
      message: authorizationUrl
        ? `Upgrade to ${target.name} ready. Pay the prorated difference and it activates instantly once confirmed.`
        : `Upgrade invoice ${payment.reference} created. It activates once the payment is verified.`,
    });
  } catch (error) {
    next(error);
  }
});

/* ---------- additional credits ---------- */

/* Purchasing stays disabled until an operator has configured a package. */
router.post("/credits/:packageId/purchase", requireOwnerAuth, async (req, res, next) => {
  try {
    const input = z
      .object({
        country: z.string().trim().max(2).optional().default(""),
        currency: z.string().trim().max(3).optional().default(""),
      })
      .parse(req.body || {});

    const pack = await one("select * from credit_packages where id = $1 and active = true", [
      req.params.packageId,
    ]);
    if (!pack) {
      return res.status(404).json({
        error: "That credit pack is not available. Credit purchases open once the SBD team configures them.",
        code: "PACKAGE_UNAVAILABLE",
      });
    }
    if (!paymentMethodsConfigured()) {
      return res.status(503).json({
        error: "Payments are not set up yet. Message us on WhatsApp (+234 906 392 4288) and we will add credits for you.",
        code: "PAYMENT_NOT_CONFIGURED",
      });
    }

    const { country, currency } = await paymentCurrencyFor(input);
    const { plan } = await currentPlan(req.user.id);
    const fx = await quoteInCurrency(Number(pack.price), currency);
    const credits = Number(pack.credits);
    const description = `${credits.toLocaleString("en-GB")} additional SBD AI credits`;
    const reference = newReference();

    const open = await one(
      `select * from payments
        where user_id = $1 and kind = 'credits' and credit_amount = $2 and status = 'pending'
        order by created_at desc limit 1`,
      [req.user.id, credits]
    );

    const payment = open
      ? await one(
          `update payments
              set amount = $2, base_amount_usd = $2, currency = 'USD', country = $3,
                  payment_currency = $4, local_amount = $5, fx_rate = $6,
                  fx_captured_at = $7, fx_source = $8, description = $9,
                  reference = case when payment_currency <> $4 or local_amount is distinct from $5 then $10 else reference end
            where id = $1
            returning *`,
          [open.id, Number(pack.price), country?.code || "", fx.currency, fx.localAmount, fx.rate, fx.capturedAt, fx.source, description, reference]
        )
      : await one(
          `insert into payments
             (user_id, plan_id, kind, credit_amount, amount, currency, base_amount_usd,
              base_currency, country, payment_currency, local_amount, fx_rate, fx_captured_at,
              fx_source, status, method, description, reference, charged_amount, provider)
           values ($1, $2, 'credits', $3, $4, 'USD', $4, 'USD', $5, $6, $7, $8, $9, $10,
                   'pending', $11, $12, $13, $4, $14)
           returning *`,
          [
            req.user.id,
            plan?.id || "starter",
            credits,
            Number(pack.price),
            country?.code || "",
            fx.currency,
            fx.localAmount,
            fx.rate,
            fx.capturedAt,
            fx.source,
            onlineEnabled() ? onlineProvider() : "transfer",
            description,
            reference,
            onlineEnabled() ? onlineProvider() : "",
          ]
        );

    let authorizationUrl = "";
    let onlineError = "";
    if (onlineEnabled()) {
      try {
        const init = await initializeOnlinePayment({
          email: req.user.email,
          payment,
          plan: { id: plan?.id || "starter", name: description },
          callbackUrl: `${env.appUrl}/dashboard?tab=usage&payment=${payment.id}`,
        });
        authorizationUrl = init.authorizationUrl;
      } catch (error) {
        console.error("[payments] credit purchase initialize failed:", error.message);
        onlineError = error.message;
      }
    }

    res.status(201).json({
      payment: paymentView(payment),
      credits,
      price: Number(pack.price),
      paymentCurrency: fx.currency,
      localAmount: fx.localAmount,
      authorizationUrl,
      onlineError,
      message: authorizationUrl
        ? `${credits.toLocaleString("en-GB")} credits ready to buy. They are added the moment the payment is confirmed.`
        : `Invoice ${payment.reference} created. The credits are added once the payment is verified.`,
    });
  } catch (error) {
    next(error);
  }
});

/* Printable receipt for one payment. Only the owner (or an operator) can read
   it; it always reflects the stored payment row and any refund on it. */
router.get("/payments/:id/receipt", requireAuth, async (req, res, next) => {
  try {
    const payment = await one(
      `select p.*, u.full_name, u.email, u.business_name, pl.name as plan_name
         from payments p
         join users u on u.id = p.user_id
         left join plans pl on pl.id = p.plan_id
        where p.id = $1`,
      [req.params.id]
    );
    if (!payment) return res.status(404).send("Receipt not found.");
    if (payment.user_id !== req.user.id && req.user.role !== "admin") {
      return res.status(404).send("Receipt not found.");
    }
    const refund = await one("select amount, currency, reason, created_at from refunds where payment_id = $1", [
      payment.id,
    ]);
    const money = (value, currency) =>
      `${currency || "USD"} ${Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const esc = (value) =>
      String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
    const date = (value) => (value ? new Date(value).toISOString().slice(0, 10) : "—");
    const status = refund ? "Refunded" : payment.status;
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Receipt ${esc(payment.reference || payment.id)}</title>
<style>
 body{font-family:ui-sans-serif,system-ui,Segoe UI,Roboto,Arial,sans-serif;color:#0f172a;margin:0;padding:40px;background:#f8fafc}
 .sheet{max-width:720px;margin:0 auto;background:#fff;padding:40px;border:1px solid #e2e8f0;border-radius:12px}
 h1{font-size:20px;margin:0 0 4px} .muted{color:#64748b;font-size:13px}
 table{width:100%;border-collapse:collapse;margin-top:24px;font-size:14px}
 th,td{padding:10px 0;border-bottom:1px solid #e2e8f0;text-align:left}
 th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#64748b}
 .total{font-size:18px;font-weight:700} .foot{margin-top:28px;font-size:12px;color:#64748b;line-height:1.6}
 @media print{body{background:#fff;padding:0}.sheet{border:0}}
</style></head><body><div class="sheet">
<h1>SBD Solutions</h1>
<div class="muted">Receipt ${esc(payment.reference || payment.id)} · issued ${date(payment.created_at)}</div>
<p><strong>${esc(payment.business_name || payment.full_name)}</strong><br /><span class="muted">${esc(payment.email)}</span></p>
<table>
<tr><th>Description</th><th>Date</th><th>Amount</th></tr>
<tr><td>${esc(payment.plan_name || payment.plan_id)}${payment.kind === "credits" ? " — extra credits" : ""}${payment.kind === "custom" ? " — custom agreement" : ""}</td><td>${date(payment.created_at)}</td><td>${money(payment.amount, payment.currency)}</td></tr>
${refund ? `<tr><td>Refund — ${esc(refund.reason || "operator refund")}</td><td>${date(refund.created_at)}</td><td>-${money(refund.amount, refund.currency)}</td></tr>` : ""}
<tr><td class="total">Total ${esc(status === "Refunded" ? "refunded" : "paid")}</td><td></td><td class="total">${money(refund ? Number(payment.amount) - Number(refund.amount) : payment.amount, payment.currency)}</td></tr>
</table>
<p class="muted">Status: ${esc(status)}${payment.verified_at ? ` · verified ${date(payment.verified_at)}` : ""}${payment.method ? ` · method ${esc(payment.method)}` : ""}</p>
<div class="foot">Unused plan credits end with the plan. Purchased credits stay.<br />
SBD Solutions · ${esc(contactAddress())}<br />
This receipt reflects the payment record held on your account. Refunds are processed by the original payment method.</div>
</div></body></html>`;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.send(html);
  } catch (error) {
    next(error);
  }
});

/* Credit transaction history for the account owner. Shows monthly allocations,
   expirations, purchased credit additions, and usage deductions. */
router.get("/credit-transactions", requireOwnerAuth, async (req, res, next) => {
  try {
    const transactions = await query(
      `select ct.*, p.name as plan_name, pay.reference as payment_reference,
              ae.id as usage_event_id, ae.cost_usd, ae.credits as usage_credits,
              cp.credits as purchased_credits, cp.price as purchased_price
         from credit_transactions ct
         left join plans p on p.id = ct.plan_id
         left join payments pay on pay.id = ct.payment_id
         left join ai_usage_events ae on ae.id = ct.usage_event_id
         left join credit_purchases cp on cp.payment_id = ct.payment_id
        where ct.user_id = $1
        order by ct.created_at desc
        limit 100`,
      [req.user.id]
    );

    res.json({
      transactions: transactions.map((row) => ({
        id: row.id,
        type: row.type,
        credits: Number(row.credits),
        balanceAfter: Number(row.balance_after),
        planName: row.plan_name || row.plan_id || "",
        periodStart: row.period_start || null,
        periodEnd: row.period_end || null,
        paymentReference: row.payment_reference || null,
        usageEventId: row.usage_event_id || null,
        usageCostUsd: row.cost_usd != null ? Number(row.cost_usd) : null,
        usageCredits: row.usage_credits != null ? Number(row.usage_credits) : null,
        purchasedCredits: row.purchased_credits != null ? Number(row.purchased_credits) : null,
        purchasedPrice: row.purchased_price != null ? Number(row.purchased_price) : null,
        note: row.note || "",
        createdAt: row.created_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
