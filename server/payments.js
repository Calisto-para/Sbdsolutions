import crypto from "node:crypto";
import { query, one } from "./db.js";
import { env } from "./env.js";
import { toMinorUnits } from "../shared/currencies.js";
import { createNotification, notifyAdministrators } from "./notify.js";
import { recordCreditTransaction, subscriptionIsPaid } from "./plans.js";
import { unblockService } from "./cancellation.js";

/* The end of one agreement, kept in step with plan-expiry.js. */
const OFFER_END_SQL = `coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days')`;

/* Plan payments. A plan change never applies on its own: it creates an invoice,
   and the subscription moves only when that invoice is verified — instantly by
   Paystack, or with one click by an operator for a bank transfer. */

export const paystackEnabled = () => Boolean(env.payments.paystack.secretKey);

export const flutterwaveEnabled = () => Boolean(env.payments.flutterwave.secretKey);

/* Flutterwave is preferred when configured; Paystack remains the fallback, so
   an existing Paystack account keeps working untouched. */
export const onlineProvider = () =>
  flutterwaveEnabled() ? "flutterwave" : paystackEnabled() ? "paystack" : "";

export const onlineEnabled = () => Boolean(onlineProvider());

export const bankEnabled = () =>
  Boolean(env.payments.bank.accountNumber && env.payments.bank.accountName);

export const paymentMethodsConfigured = () => onlineEnabled() || bankEnabled();

export function paymentConfig() {
  return {
    online: onlineEnabled() ? { provider: onlineProvider() } : null,
    bank: bankEnabled()
      ? {
          name: env.payments.bank.name,
          accountName: env.payments.bank.accountName,
          accountNumber: env.payments.bank.accountNumber,
          instructions: env.payments.bank.instructions,
        }
      : null,
  };
}

export function newReference() {
  const stamp = Date.now().toString(36).toUpperCase();
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `SBD-${stamp}-${suffix}`;
}

export const paymentView = (row) => ({
  id: row.id,
  planId: row.plan_id,
  /* `amount`/`currency` are the official USD price and never change. */
  amount: Number(row.amount),
  currency: row.currency || "USD",
  baseAmountUsd: Number(row.base_amount_usd ?? row.amount ?? 0),
  baseCurrency: row.base_currency || "USD",
  country: row.country || "",
  paymentCurrency: row.payment_currency || row.currency || "USD",
  localAmount: row.local_amount == null ? null : Number(row.local_amount),
  fxRate: row.fx_rate == null ? null : Number(row.fx_rate),
  fxCapturedAt: row.fx_captured_at || null,
  fxSource: row.fx_source || "",
  provider: row.provider || "",
  providerReference: row.provider_reference || "",
  kind: row.kind || "plan",
  creditAmount: row.credit_amount == null ? null : Number(row.credit_amount),
  proration: row.proration || {},
  targetPlanId: row.target_plan_id || "",
  status: row.status,
  method: row.method,
  description: row.description,
  reference: row.reference || "",
  note: row.note || "",
  rejectedReason: row.rejected_reason || "",
  verifiedAt: row.verified_at,
  createdAt: row.created_at,
  chargedAmount: row.charged_amount ? Number(row.charged_amount) : null,
  tokenLimit: row.token_limit,
  underlyingCost: row.underlying_cost ? Number(row.underlying_cost) : null,
});

async function paystack(path, options = {}) {
  const response = await fetch(`${env.payments.paystack.apiUrl}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${env.payments.paystack.secretKey}`,
      "content-type": "application/json",
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.status === false) {
    throw new Error(data.message || `Paystack responded with HTTP ${response.status}`);
  }
  return data.data || {};
}

/* Charge the local amount the customer was shown, in the currency they were
   shown, with the reference recorded on the invoice. The USD price stays the
   official value; nothing here rewrites it. */
export async function initializePaystack({ email, payment, plan, callbackUrl }) {
  const currency = payment.payment_currency || "USD";
  const amount = toMinorUnits(payment.local_amount ?? payment.amount, currency);
  const reference = payment.reference;
  const data = await paystack("/transaction/initialize", {
    method: "POST",
    body: JSON.stringify({
      email,
      amount,
      currency,
      reference,
      callback_url: callbackUrl,
      metadata: {
        planId: plan.id,
        planName: plan.name,
        invoiceId: payment.id,
        baseAmountUsd: Number(payment.base_amount_usd ?? payment.amount),
        paymentCurrency: currency,
        localAmount: Number(payment.local_amount ?? payment.amount),
        fxRate: payment.fx_rate == null ? null : Number(payment.fx_rate),
      },
    }),
  });
  if (!data.authorization_url) throw new Error("Paystack did not return a payment link.");
  return { authorizationUrl: data.authorization_url, reference: data.reference || reference };
}

export async function verifyPaystack(reference) {
  return paystack(`/transaction/verify/${encodeURIComponent(reference)}`);
}

/* Flutterwave's Standard API works the same way: the server creates a hosted
   checkout for the exact local amount and later verifies it by our own
   transaction reference. */
async function flutterwave(path, options = {}) {
  const response = await fetch(`${env.payments.flutterwave.apiUrl}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${env.payments.flutterwave.secretKey}`,
      "content-type": "application/json",
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.status === "error") {
    throw new Error(data.message || `Flutterwave responded with HTTP ${response.status}`);
  }
  return data.data || {};
}

export async function initializeFlutterwave({ email, payment, plan, callbackUrl }) {
  const currency = payment.payment_currency || "USD";
  const amount = Number(payment.local_amount ?? payment.amount);
  const reference = payment.reference;
  const data = await flutterwave("/payments", {
    method: "POST",
    body: JSON.stringify({
      tx_ref: reference,
      amount,
      currency,
      redirect_url: callbackUrl,
      customer: { email },
      customizations: {
        title: "SBD Solutions",
        description: `${plan.name} plan`,
      },
      meta: {
        planId: plan.id,
        invoiceId: payment.id,
        baseAmountUsd: Number(payment.base_amount_usd ?? payment.amount),
        paymentCurrency: currency,
        localAmount: amount,
        fxRate: payment.fx_rate == null ? null : Number(payment.fx_rate),
      },
    }),
  });
  if (!data.link) throw new Error("Flutterwave did not return a payment link.");
  return { authorizationUrl: data.link, reference };
}

/* Flutterwave reports amounts in major units (e.g. 20,489.35 NGN), unlike
   Paystack's minor units. Both are normalised to a common shape so the
   invoice check is identical for either provider. */
export async function verifyFlutterwave(reference) {
  const data = await flutterwave(
    `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`
  );
  const currency = String(data.currency || "").toUpperCase();
  return {
    status: data.status,
    amount: toMinorUnits(Number(data.amount || 0), currency || "USD"),
    currency,
    reference: data.tx_ref || reference,
    providerReference: data.id == null ? "" : String(data.id),
    authorizationCode: data.card?.token || "",
  };
}

/* One entry point for checkout, whichever provider is configured. */
export async function initializeOnlinePayment(options) {
  return onlineProvider() === "flutterwave"
    ? initializeFlutterwave(options)
    : initializePaystack(options);
}

export async function verifyOnlinePayment(payment) {
  if (onlineProvider() === "flutterwave") return verifyFlutterwave(payment.reference);
  const data = await verifyPaystack(payment.reference);
  return {
    status: data.status,
    amount: Number(data.amount),
    currency: String(data.currency || "").toUpperCase(),
    reference: data.reference || payment.reference,
    providerReference: data.reference || "",
    /* Paystack returns a reusable authorisation token for an approved card.
       It is not a card number and is the only thing automatic renewal needs. */
    authorizationCode: data.authorization?.authorization_code || "",
  };
}

/* Store the provider's authorisation token for optional automatic renewal.
   No card number, CVV or expiry is ever kept. */
export async function saveRenewalAuthorization(userId, provider, authorizationCode) {
  if (!userId || !authorizationCode) return false;
  await query(
    `update subscriptions
        set renewal_authorization = $2, renewal_provider = $3, updated_at = now()
      where user_id = $1`,
    [userId, String(authorizationCode).slice(0, 255), String(provider || "").slice(0, 40)]
  );
  return true;
}

/* Automatic renewal can charge a saved authorisation only on Paystack. When
   the configured provider cannot do that, the option stays unavailable rather
   than pretending a renewal happened. */
export function autoRenewChargeSupported() {
  return onlineProvider() === "paystack" && paystackEnabled();
}

/* Charge one renewal against the saved authorisation. Returns whether the
   provider reports success; credits are only allocated later, by the ordinary
   verified-payment activation path. */
export async function chargeStoredAuthorization({ payment, email, authorizationCode }) {
  if (!autoRenewChargeSupported()) {
    throw new Error(
      "Automatic renewal is not available with the configured payment provider. Renew manually from the dashboard."
    );
  }
  if (!authorizationCode) throw new Error("No saved card authorisation is on this account.");
  const currency = String(payment.payment_currency || payment.currency || "USD").toUpperCase();
  const amount = toMinorUnits(payment.local_amount ?? payment.amount, currency);
  const data = await paystack("/transaction/charge_authorization", {
    method: "POST",
    body: JSON.stringify({
      authorization_code: authorizationCode,
      email,
      amount,
      currency,
      /* The invoice reference is reused, so a retried sweep asks the provider
         about the same transaction instead of charging a new one. */
      reference: payment.reference,
      metadata: { invoiceId: payment.id, renewal: true },
    }),
  });
  return { paid: providerSaysPaid(data), data };
}

/* Providers report success differently; this keeps the route readable. */
export function providerSaysPaid(data) {
  const status = String(data?.status || "").toLowerCase();
  return status === "success" || status === "successful";
}

/* ---------- webhook signature verification ---------- */

/**
 * Verify a Paystack webhook signature. Paystack sends `x-paystack-signature`:
 * hex HMAC-SHA512 of the exact request body, keyed with the secret key.
 * The composite `t=…,v1=…` form is also accepted (it includes a timestamp), so
 * either signing scheme is validated. Returns the matching secret, or null.
 */
export function verifyPaystackSignature(rawBody, header, secrets, now = Math.floor(Date.now() / 1000)) {
  if (!Buffer.isBuffer(rawBody) || typeof header !== "string" || !header) return null;

  /* Plain hex form: the whole header is the signature over the raw body. */
  if (!header.includes("=")) {
    const hex = header.trim();
    if (!/^[0-9a-f]{128}$/i.test(hex)) return null;
    for (const secret of secrets) {
      if (!secret) continue;
      const expected = crypto.createHmac("sha512", secret).update(rawBody).digest("hex");
      if (crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(hex, "hex"))) return secret;
    }
    return null;
  }

  let t = null;
  const entries = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === "t") {
      if (t !== null || !/^[0-9]+$/.test(value)) return null;
      t = Number(value);
    } else if (key === "v1") {
      const j = value.indexOf(":");
      if (j !== -1) entries.push({ hex: value.slice(j + 1) });
    }
  }
  if (t === null || entries.length === 0) return null;
  if (Math.abs(now - t) > 300) return null;

  for (const secret of secrets) {
    if (!secret) continue;
    const expected = crypto
      .createHmac("sha512", secret)
      .update(`${t}.`)
      .update(rawBody)
      .digest("hex");
    for (const { hex } of entries) {
      if (!/^[0-9a-f]{128}$/.test(hex)) continue;
      if (crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(hex, "hex"))) return secret;
    }
  }
  return null;
}

/**
 * Verify a Flutterwave webhook signature.
 * v3: `verif-hash` header equals the secret hash (body not covered).
 * v4: `flutterwave-signature` header is base64 HMAC-SHA256 of the raw body.
 * Returns true when the request is from Flutterwave.
 */
export function verifyFlutterwaveSignature(rawBody, headers, secretHash) {
  if (!secretHash) return false;
  const flwSig = headers["flutterwave-signature"];
  if (typeof flwSig === "string" && flwSig) {
    const expected = crypto
      .createHmac("sha256", secretHash)
      .update(rawBody)
      .digest("base64");
    return (
      flwSig.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(flwSig), Buffer.from(expected))
    );
  }
  const verifHash = headers["verif-hash"];
  if (typeof verifHash === "string" && verifHash) {
    return verifHash === secretHash;
  }
  return false;
}

/**
 * Activate a plan from a provider webhook. The invoice is matched by the
 * provider's transaction reference (our `SBD-…` invoice reference that we
 * passed as `tx_ref`/`reference` to the provider).
 *
 * This is intentionally separate from the customer-facing verify endpoint:
 * the webhook has no session, so it looks the payment up by reference alone
 * and only ever activates a pending invoice whose amount and currency match.
 */
export async function activatePaymentFromWebhook(payment, provider, data) {
  if (payment.status === "paid") return { activated: false, payment, message: "Already verified." };

  const providerReference = String(
    data?.id != null ? data.id : data?.tx_ref || data?.reference || ""
  );

  /* The same provider transaction must never pay two invoices, even when two
     webhook deliveries race. */
  if (providerReference) {
    const used = await one(
      "select id, reference from payments where provider = $1 and provider_reference = $2 and id <> $3 limit 1",
      [provider, providerReference, payment.id]
    );
    if (used) {
      return {
        activated: false,
        payment,
        message: `This ${provider} transaction already paid invoice ${used.reference}. Nothing was activated.`,
      };
    }
  }
  const currency = String(data?.currency || "").toUpperCase();
  /* Paystack reports minor units (kobo/cents); Flutterwave reports major units.
     Both are normalised to minor units before the invoice is compared. */
  const reported = Number(data?.charged_amount ?? data?.amount ?? 0);
  const paidMinor =
    provider === "flutterwave" ? toMinorUnits(reported, currency || "USD") : reported;

  const expectedCurrency = String(payment.payment_currency || payment.currency || "USD").toUpperCase();
  const expectedMinor = toMinorUnits(payment.local_amount ?? payment.amount, expectedCurrency);

  if (currency && currency !== expectedCurrency) {
    return {
      activated: false,
      payment,
      message: `Webhook currency ${currency} does not match the invoice (${expectedCurrency}). Nothing was activated; the SBD team will reconcile it.`,
    };
  }
  if (!Number.isFinite(paidMinor) || Math.abs(paidMinor - expectedMinor) > 1) {
    return {
      activated: false,
      payment,
      message: `Webhook amount does not match the invoice. Nothing was activated; the SBD team will reconcile it.`,
    };
  }

  await query(
    `update payments
        set provider = $2,
            provider_reference = $3,
            currency = coalesce(nullif(currency, ''), 'USD')
      where id = $1`,
    [payment.id, provider, providerReference]
  );
  try {
    await saveRenewalAuthorization(
      payment.user_id,
      provider,
      data?.authorization?.authorization_code || data?.card?.token || ""
    );
  } catch (error) {
    console.error(`[payments] could not save renewal authorisation: ${error.message}`);
  }

  const activated = await activatePayment(payment, { method: provider });
  const what =
    (payment.kind || "plan") === "credits"
      ? "your extra credits have been added"
      : (payment.kind || "plan") === "upgrade"
        ? "your upgrade is active now"
        : "the plan is active now";
  return { activated: true, payment: activated, message: `Payment received — ${what}.` };
}

/* Confirm a signed webhook with the provider itself, then activate.

   A valid signature proves the request came from the provider. It does not
   prove the money is there: the transaction could be failed, reversed or for
   another amount. The server therefore asks the provider API with its secret
   key and compares the status, currency and amount to the invoice. Only then
   does it activate, with the same code path an operator's Verify button uses.

   This is safe to call twice: an already paid invoice returns at once, and the
   activation itself is idempotent. */
export async function confirmWebhookPayment(payment, provider) {
  if (!payment) return { activated: false, payment, message: "No invoice matches this transaction." };
  if (payment.status === "paid") return { activated: false, payment, message: "Already verified." };

  let verified;
  try {
    if (provider === "flutterwave") {
      verified = await verifyFlutterwave(payment.reference);
    } else {
      const data = await verifyPaystack(payment.reference);
      verified = {
        status: data.status,
        /* Paystack verify reports minor units already. */
        amount: Number(data.amount),
        currency: String(data.currency || "").toUpperCase(),
        reference: data.reference || payment.reference,
        providerReference: data.reference || "",
        authorizationCode: data.authorization?.authorization_code || "",
      };
    }
  } catch (error) {
    return {
      activated: false,
      payment,
      message: `The provider could not confirm this payment: ${error.message}`,
    };
  }

  if (!providerSaysPaid({ status: verified.status })) {
    return { activated: false, payment, message: "The provider does not report this payment as paid." };
  }

  const expectedCurrency = String(payment.payment_currency || payment.currency || "USD").toUpperCase();
  if (verified.currency && verified.currency !== expectedCurrency) {
    return {
      activated: false,
      payment,
      message: `The provider charged ${verified.currency} but this invoice is in ${expectedCurrency}. Nothing was activated.`,
    };
  }
  const expectedMinor = toMinorUnits(payment.local_amount ?? payment.amount, expectedCurrency);
  if (!Number.isFinite(Number(verified.amount)) || Math.abs(Number(verified.amount) - expectedMinor) > 1) {
    return { activated: false, payment, message: "The provider amount does not match this invoice. Nothing was activated." };
  }

  if (verified.providerReference) {
    const used = await one(
      "select id, reference from payments where provider = $1 and provider_reference = $2 and id <> $3 limit 1",
      [provider, verified.providerReference, payment.id]
    );
    if (used) {
      return {
        activated: false,
        payment,
        message: `This ${provider} transaction already paid invoice ${used.reference}. Nothing was activated.`,
      };
    }
  }
  await query(
    `update payments set provider = $2, provider_reference = $3 where id = $1`,
    [payment.id, provider, verified.providerReference || ""]
  ).catch((error) => console.error(`[payments] could not record the provider reference: ${error.message}`));
  try {
    await saveRenewalAuthorization(payment.user_id, provider, verified.authorizationCode);
  } catch (error) {
    console.error(`[payments] could not save renewal authorisation: ${error.message}`);
  }

  const activated = await activatePayment(payment, { method: provider });
  const what =
    (payment.kind || "plan") === "credits"
      ? "your extra credits have been added"
      : (payment.kind || "plan") === "upgrade"
        ? "your upgrade is active now"
        : (payment.kind || "plan") === "custom"
          ? "your custom agreement is active now"
          : "the plan is active now";
  return { activated: true, payment: activated, message: `Payment received — ${what}.` };
}

/* Create the paying account's subscription row if it is missing, without
   disturbing an existing row (one row per user). The verification then updates
   that row to the purchased plan, so a new account is always associated with
   the payment it made. */
async function ensureSubscriptionRow(userId, planId) {
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled)
     values ($1, $2, 'unpaid', false)
     on conflict (user_id) do nothing`,
    [userId, planId]
  );
}

/* How long a paid one-off engagement stays in force. It is a single paid
   term, not a subscription: when the term ends the engagement's extra seats
   and plan access end too (granted credits stay in the purchased balance). */
export const ONE_OFF_TERM_DAYS = 30;

export function oneOffTermEnd(from = new Date(), days = ONE_OFF_TERM_DAYS) {
  const length = Math.max(1, Number(days) || ONE_OFF_TERM_DAYS);
  return new Date(new Date(from).getTime() + length * 24 * 60 * 60 * 1000);
}

/* The agreed term of a one-off engagement. The operator may choose the start
   date; the agreed number of days is counted from that date. When the date is
   today or already past, the term starts at activation. The offer's "valid
   until" date only limits when the customer may accept — it never shortens a
   term the customer has already paid for. */
export function customEngagementTerm(offer, from = new Date()) {
  const termDays = Math.max(
    1,
    Number(offer?.term_days || (offer?.billing_period === "annual" ? 365 : 30))
  );
  const raw = offer?.starts_on;
  const startOfDay = raw
    ? raw instanceof Date
      ? new Date(raw)
      : new Date(`${String(raw).slice(0, 10)}T00:00:00.000Z`)
    : null;
  const validStart = startOfDay && !Number.isNaN(startOfDay.getTime());
  const startsAt =
    validStart && startOfDay.getTime() > new Date(from).getTime()
      ? startOfDay
      : new Date(from);
  return { days: termDays, startsAt, endsAt: oneOffTermEnd(startsAt, termDays) };
}

/* When an offer's "valid until" date stops an engagement. The date the
   customer is shown is a whole day, so the offer ends when that day ends
   (UTC) — "valid until 6 Dec" ends when 7 Dec begins. */
export function offerEndDeadline(expiresAt) {
  if (!expiresAt) return null;
  const end = new Date(expiresAt);
  if (Number.isNaN(end.getTime())) return null;
  const dayEnd = new Date(end);
  dayEnd.setUTCHours(0, 0, 0, 0);
  dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
  return dayEnd;
}

/* Put a paid engagement in force as the customer's current plan.

   Used when the recurring plan is expired (or was never paid): leaving the
   old plan as "current" meant a customer who had just paid for a custom
   engagement still saw an expired plan, zero seats and no AI. The custom plan
   row carries the engagement's name, price and customer limit only. It has
   no seats or credits of its own: plans.activeOneOffTotals() sums those from
   every engagement that still has time on its term, so a second purchase adds
   to the first and an ended engagement stops counting immediately. */
export async function provisionOneOffEngagementPlan(userId, offer, expiresAt) {
  const planId = `custom-${String(offer.id).replace(/-/g, "").slice(0, 12)}`;
  const features = String(offer.included_features || "")
    .split(/[,\n]/)
    .map((line) => line.trim())
    .filter(Boolean);
  const customers = Math.max(0, Number(offer.customer_limit || 0));

  await query(
    `insert into plans
       (id, name, price, currency, assistant_limit, message_limit, token_limit, credit_limit,
        features, sort_order, custom, billing_note, token_price_hidden, underlying_cost,
        custom_request_id, unlimited_credits, staff_limit, one_off_carrier)
     values ($1,$2,$3,$4,0,$5,0,0,$6::jsonb,100,true,$7,true,null,$8,false,0,true)
     on conflict (id) do update
       set name = excluded.name, price = excluded.price, currency = excluded.currency,
           assistant_limit = 0, message_limit = excluded.message_limit,
           credit_limit = 0, features = excluded.features,
           billing_note = excluded.billing_note, custom_request_id = excluded.custom_request_id,
           unlimited_credits = false, staff_limit = 0, one_off_carrier = true`,
    [
      planId,
      offer.name,
      Number(offer.price),
      offer.currency || "USD",
      customers,
      JSON.stringify(features.length ? features : [`${Number(offer.credits || 0).toLocaleString("en-US")} SBD AI credits`]),
      `${offer.currency || "USD"} ${Number(offer.price).toFixed(2)} one-off engagement`,
      offer.request_id,
    ]
  );

  /* The carrier period is the TRUE latest end of every live engagement, not
     "the later of the old row value and this one". The old rule kept an early
     purchase's longer-looking date even after the real latest engagement ended
     sooner, so the screen showed two different end dates. */
  const before = await one(
    `select s.current_period_end, coalesce(p.one_off_carrier, false) as one_off_carrier
       from subscriptions s left join plans p on p.id = s.plan_id
      where s.user_id = $1`,
    [userId]
  );
  const continuesCarrier = Boolean(before?.one_off_carrier);
  const live = await one(
    `select max(${OFFER_END_SQL}) as ends_at
       from custom_offers o join custom_requests r on r.id = o.request_id
      where r.user_id = $1 and o.status = 'paid' and o.billing_period = 'one-off'
        and o.ended_at is null and ${OFFER_END_SQL} > now()`,
    [userId]
  );
  const targetEnd = live?.ends_at || expiresAt;
  await query(
    `update subscriptions
        set plan_id = $2,
            status = 'active',
            ai_enabled = true,
            cancel_at_period_end = false,
            custom_activated_at = coalesce(custom_activated_at, now()),
            custom_previous_plan_id = coalesce(custom_previous_plan_id, plan_id),
            period_start_at = case
              when $4::boolean then coalesce(period_start_at, now())
              else now()
            end,
            current_period_end = $3::timestamptz,
            custom_offer_expires_at = $3::timestamptz,
            updated_at = now()
      where user_id = $1`,
    [userId, planId, targetEnd, continuesCarrier]
  );

  return planId;
}

/* A verified one-off custom offer grants what was agreed. While the customer's
   recurring plan is paid, the engagement sits on top of it (extra seats and
   granted credits) without replacing it. When the recurring plan is expired
   or unpaid, the paid engagement becomes the current plan for its term, so
   accepting the custom plan fixes the expired plan instead of leaving it in
   force. */
async function applyOneOffOffer(payment, offer, terms) {
  const credits = Math.max(0, Number(offer.credits || 0));
  const grantedAt = new Date().toISOString();
  /* The operator may agree a shorter or longer run than the 30-day default
     ("for a day" is one day) and may choose the start date. The term is
     stamped on the offer itself so each engagement keeps its own end,
     independent of any later purchase. The offer's acceptance deadline does
     not shorten the paid term. */
  const term = customEngagementTerm(offer);
  const termDays = term.days;
  const expiresAt = term.endsAt.toISOString();

  /* The account may never have opened the dashboard, so the subscription row
     has to exist before its terms can be recorded. */
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled)
     values ($1, 'starter', 'unpaid', false)
     on conflict (user_id) do nothing`,
    [payment.user_id]
  );

  const snapshot = {
    ...terms,
    creditsGranted: credits,
    activatedAt: grantedAt,
    expiresAt,
    paymentId: payment.id,
  };

  /* The offer's own credits_granted is the lock: an engagement is granted
     once, even when a retried webhook, a second click or an operator repair
     calls this again. It also lets several agreements grant credits without
     one overwriting the other's marker. */
  const claimed = await one(
    `update custom_offers
        set credits_granted = coalesce(credits_granted, $2::numeric),
            credits_remaining = coalesce(credits_remaining, $2::numeric)
      where id = $1 and credits_granted is null
      returning id`,
    [offer.id, credits]
  );
  const granted = claimed
    ? await one(
        `update subscriptions
            set bonus_credits = coalesce(bonus_credits, 0) + $2::numeric,
                custom_offer_id = $3,
                custom_offer_terms = $4::jsonb,
                custom_offer_activated_at = now(),
                custom_offer_expires_at = $5::timestamptz,
                updated_at = now()
          where user_id = $1
          returning credits_used, bonus_credits`,
        [payment.user_id, credits, offer.id, JSON.stringify(snapshot), expiresAt]
      )
    : null;

  /* The consumption figure is kept with the grant, so when the term ends the
     expiry sweep knows exactly what was spent after the credits arrived and
     withdraws only what is left of them. */
  await query(
    `update custom_offers
        set activated_at = coalesce(activated_at, $2::timestamptz),
            term_days = coalesce(term_days, $3),
            term_ends_at = coalesce(term_ends_at, $4::timestamptz),
            credits_granted = coalesce(credits_granted, $6::numeric),
            credits_remaining = coalesce(credits_remaining, $6::numeric),
            credits_used_at_grant = coalesce(
              credits_used_at_grant,
              (select credits_used from subscriptions where user_id = $5)
            )
      where id = $1`,
    [offer.id, grantedAt, termDays, expiresAt, payment.user_id, credits]
  );

  if (granted && credits > 0) {
    const after = granted;
    /* Granted credits join the same purchased/extra credit bucket, so the
       existing audit type is used rather than inventing a second ledger. */
    await recordCreditTransaction(
      payment.user_id,
      "purchased_add",
      credits,
      Number(after?.credits_used || 0) + Number(after?.bonus_credits || 0),
      {
        planId: payment.plan_id,
        paymentId: payment.id,
        note: `Custom one-off offer "${offer.name}": ${credits.toLocaleString("en-GB")} credits granted (${terms.currency} ${Number(
          terms.price || 0
        ).toFixed(2)}). Existing plan credits were kept.`,
      }
    );
  }

  /* Keep the recurring plan when it is still paid. Otherwise the engagement
     is the only current entitlement: put it in force now (an already-promoted
     account is paid, so a retried verification does nothing). */
  const current = await one(
    `select s.status, s.current_period_end, p.one_off_carrier
       from subscriptions s left join plans p on p.id = s.plan_id
      where s.user_id = $1`,
    [payment.user_id]
  );
  const basePaid =
    current &&
    (await subscriptionIsPaid(current)) &&
    !current.one_off_carrier;
  /* An active carrier is refreshed so its period covers the new engagement. */
  if (!basePaid) {
    await provisionOneOffEngagementPlan(payment.user_id, offer, expiresAt);
  }
}

/* Snapshot an offer's agreed terms for storage on the subscription. */
export function customOfferTerms(offer) {
  return {
    offerId: offer.id,
    requestId: offer.request_id,
    name: offer.name,
    description: offer.description || "",
    price: Number(offer.price || 0),
    currency: offer.currency || "USD",
    billingPeriod: offer.billing_period || "one-off",
    credits: offer.credits == null ? null : Number(offer.credits),
    customerLimit: offer.customer_limit == null ? null : Number(offer.customer_limit),
    websiteLimit: offer.website_limit == null ? null : Number(offer.website_limit),
    assistantLimit:
      offer.assistant_limit == null && offer.website_limit == null
        ? null
        : Number(offer.assistant_limit ?? offer.website_limit),
    /* The agreed employee / support-staff allowance is part of the terms
       the customer accepted, so it is snapshotted with the rest. */
    staffAllowance: offer.staff_allowance == null ? null : Number(offer.staff_allowance),
    includedFeatures: offer.included_features || "",
    conditions: offer.conditions || "",
    zeroCost: Boolean(offer.zero_cost),
  };
}

/* Provision a monthly or annual custom plan onto the account's subscription.
   Used by the payment verification path and by the repair that creates the
   missing subscription row for an existing custom plan record. */
export async function provisionCustomPlanSubscription(userId, offer, offerTerms) {
  const planId = `custom-${String(offer.id).replace(/-/g, "").slice(0, 12)}`;
  const features = String(offer.included_features || "")
    .split(/[,\n]/)
    .map((line) => line.trim())
    .filter(Boolean);
  const credits = Math.max(0, Number(offer.credits || 0));
  const customers = Math.max(0, Number(offer.customer_limit || 0));
  /* The AI agent allowance is its own agreed figure. The website count is
     a separate term and must never be used as the agent limit. */
  const agents = Math.max(0, Number(offer.assistant_limit ?? offer.website_limit ?? 0));
  /* The agreed employee allowance becomes the custom plan's seat limit,
     which is what the staff seat check reads. NULL means the agreement
     stated no figure. */
  const staffAllowance =
    offer.staff_allowance == null ? null : Math.max(0, Number(offer.staff_allowance));
  await query(
    `insert into plans
       (id, name, price, currency, assistant_limit, message_limit, token_limit, credit_limit,
        features, sort_order, custom, billing_note, token_price_hidden, underlying_cost,
        custom_request_id, unlimited_credits, staff_limit)
     values ($1,$2,$3,$4,$5,$6,0,$7,$8::jsonb,100,true,$9,true,null,$10,false,$11)
     on conflict (id) do update
       set name = excluded.name, price = excluded.price, currency = excluded.currency,
           assistant_limit = excluded.assistant_limit, message_limit = excluded.message_limit,
           credit_limit = excluded.credit_limit, features = excluded.features,
           billing_note = excluded.billing_note, custom_request_id = excluded.custom_request_id,
           unlimited_credits = false, staff_limit = excluded.staff_limit`,
    [
      planId,
      offer.name,
      Number(offer.price),
      offer.currency || "USD",
      agents,
      customers,
      credits,
      JSON.stringify(features.length ? features : [`${credits.toLocaleString("en-US")} SBD AI credits`]),
      `${offer.currency || "USD"} ${Number(offer.price).toFixed(2)} per ${offer.billing_period === "annual" ? "year" : "month"} by agreement`,
      offer.request_id,
      staffAllowance,
    ]
  );

  const interval = offer.billing_period === "annual" ? "365 days" : "30 days";
  /* A first custom agreement starts today. Registration gives every account
     a free Starter row whose current_period_end is already 30 days ahead;
     extending that date would charge one month and hand over two. Only a
     plan that is already paid keeps its running period and extends it.
     Consumed credits and purchased credits are kept, so usage history is
     never wiped by a plan change. */
  const running = await one(
    `select s.status, s.current_period_end, s.period_start_at,
            coalesce(p.one_off_carrier, false) as one_off_carrier,
            coalesce(p.custom, false) as custom_plan
       from subscriptions s left join plans p on p.id = s.plan_id
      where s.user_id = $1`,
    [userId]
  );
  const standardPaid = Boolean(
    running &&
      !running.one_off_carrier &&
      !running.custom_plan &&
      (await subscriptionIsPaid(running))
  );

  /* A standard plan and a custom agreement run at the same time.

     The subscriptions row belongs to the standard plan. When it is paid, the
     agreement must not take the row over: it keeps its own plan row, its own
     term on custom_offers, its own seats (summed by the account reads) and
     its own credit grant in the extra-credit bucket. The grant is tracked on
     the offer, so ending this agreement withdraws only what is left of it and
     never touches the standard plan, another agreement or purchased credits.

     Each agreement is granted once: the offer's own credits_granted is the
     lock, so a retried webhook or an operator repair cannot add it twice. */
  if (standardPaid) {
    const grant = await one(
      `update custom_offers
          set activated_at = coalesce(activated_at, now()),
              term_days = coalesce(term_days, $2),
              term_ends_at = coalesce(term_ends_at, coalesce(activated_at, now()) + ($2 || ' days')::interval),
              credits_granted = case when $3::numeric > 0 then coalesce(credits_granted, $3::numeric) else credits_granted end,
              credits_remaining = case when $3::numeric > 0 then coalesce(credits_remaining, $3::numeric) else credits_remaining end,
              updated_at = now()
        where id = $1 and credits_granted is null
        returning credits_granted`,
      [offer.id, offer.billing_period === "annual" ? 365 : 30, credits]
    );
    if (grant && credits > 0) {
      const before = await one(
        `update subscriptions
            set bonus_credits = coalesce(bonus_credits, 0) + $2::numeric,
                updated_at = now()
          where user_id = $1
          returning credits_used, bonus_credits`,
        [userId, credits]
      );
      await recordCreditTransaction(
        userId,
        "purchased_add",
        credits,
        Number(before?.credits_used || 0) + Number(before?.bonus_credits || 0),
        {
          planId,
          note: `Custom agreement "${offer.name}" (offer ${offer.id}) granted ${credits.toLocaleString(
            "en-GB"
          )} credits for its own term. The standard plan and its credits were not changed.`,
        }
      );
    }
    /* The marker records the latest agreement for the dashboards. It never
       changes the standard plan, its period or its AI access. */
    await query(
      `update subscriptions
          set custom_offer_id = $2,
              custom_offer_terms = $3::jsonb,
              custom_offer_activated_at = now(),
              custom_offer_expires_at = (select term_ends_at from custom_offers where id = $2),
              updated_at = now()
        where user_id = $1`,
      [userId, offer.id, JSON.stringify(offerTerms)]
    );
    return;
  }

  const extendsPaidPeriod = Boolean(
    running && !running.one_off_carrier && (await subscriptionIsPaid(running))
  );
  const periodBase = extendsPaidPeriod ? "greatest(current_period_end, now())" : "now()";
  await query(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end)
     values ($1, $2, 'active', true, now())
     on conflict (user_id) do nothing`,
    [userId, planId]
  );
  /* One statement moves the account onto the agreed plan and records
     the accepted terms, conditional on this offer not already being on
     the account. That condition is the lock: two operators clicking at
     once, or a repair racing a webhook, can never buy a second billing
     period. The terms are stored on the subscription too, so the
     customer and operator dashboards read the same agreement even after
     the request record is edited. */
  await query(
    `update subscriptions
        set plan_id = $2,
            status = 'active',
            ai_enabled = true,
            cancel_at_period_end = false,
            custom_activated_at = now(),
            custom_previous_plan_id = coalesce(custom_previous_plan_id, plan_id),
            period_start_at = case
              when $6::boolean then coalesce(period_start_at, now())
              else now()
            end,
            current_period_end = ${periodBase} + interval '${interval}',
            custom_offer_id = $3,
            custom_offer_terms = $4::jsonb,
            custom_offer_activated_at = now(),
            custom_offer_expires_at = ${periodBase} + interval '${interval}',
            staff_allowance = coalesce($5::integer, staff_allowance),
            updated_at = now()
      where user_id = $1 and custom_offer_id is distinct from $3::uuid`,
    [userId, planId, offer.id, JSON.stringify(offerTerms), staffAllowance, extendsPaidPeriod]
  );

  /* The agreement's own due time is stamped on the offer from the period
     the subscription just received. Custom plans are then read — and
     expired — from this term, exactly like a standard plan's due time,
     instead of trusting a subscription column another purchase may have
     extended. */
  await query(
    `update custom_offers
        set activated_at = coalesce(activated_at, now()),
            term_days = coalesce(term_days, $2),
            term_ends_at = coalesce(
              term_ends_at,
              (select current_period_end from subscriptions where user_id = $3)
            ),
            updated_at = now()
      where id = $1`,
    [offer.id, offer.billing_period === "annual" ? 365 : 30, userId]
  );
}

/* Applies a verified invoice. Three kinds share this one entry point:
   - plan     : a new plan or a renewal — the period restarts and the plan's
                monthly allowance is reset (purchased credits are kept)
   - upgrade  : a mid-cycle move to a higher plan — the plan changes, the
                billing date and consumed usage are not reset
   - credits  : a one-off pack of extra credits, added exactly once
   Safe to call twice — an already-paid invoice is returned. */
export async function activatePayment(payment, options = {}) {
  if (payment.status === "paid") return payment;
  return applyPaidInvoice(payment, options);
}

async function applyPaidInvoice(payment, { verifiedBy = null, method = "", repair = false } = {}) {
  const kind = payment.kind || "plan";
  /* A paid one-off engagement grants credits and allowances but does not buy
     or re-enable a recurring plan, so it must not unblock a cancelled service. */
  let oneOffEngagement = false;

  if (kind === "credits") {
    const credits = Number(payment.credit_amount || 0);
    if (!Number.isFinite(credits) || credits <= 0) {
      throw new Error("This credit purchase has no credit amount.");
    }
    /* A credit pack only adds credits. A missing subscription row is created
       unpaid with AI switched off, so buying credits never activates a plan —
       but the credits are never lost against zero rows either. */
    await ensureSubscriptionRow(payment.user_id, "starter");
    /* The unique index on payment_id is the idempotency lock: a duplicate
       webhook or a double click cannot add the credits twice. */
    const purchase = await one(
      `insert into credit_purchases (user_id, payment_id, package_id, credits, price, currency)
       values ($1, $2, null, $3, $4, $5)
       on conflict (payment_id) do nothing
       returning id`,
      [payment.user_id, payment.id, credits, Number(payment.amount || 0), payment.currency || "USD"]
    );
    if (purchase) {
      const beforeCredits = Number((await one("select bonus_credits from subscriptions where user_id = $1", [payment.user_id]))?.bonus_credits || 0);
      await query(
        `update subscriptions
            set bonus_credits = coalesce(bonus_credits, 0) + $2::numeric,
                updated_at = now()
          where user_id = $1`,
        [payment.user_id, credits]
      );
      await recordCreditTransaction(payment.user_id, "purchased_add", credits,
        beforeCredits + credits + Number((await one("select credits_used from subscriptions where user_id = $1", [payment.user_id]))?.credits_used || 0),
        {
          planId: payment.plan_id,
          paymentId: payment.id,
          note: `Purchased credits added: ${credits.toLocaleString()} credits (${Number(payment.amount || 0).toFixed(2)} ${payment.currency || "USD"})`,
        }
      );
    }
  } else if (kind === "custom") {
    /* A verified custom offer is provisioned onto the existing subscription:
       a monthly/annual offer points the subscription at one custom plan that
       carries the agreed allowances, while a one-off engagement keeps the
       recurring plan and grants its credits and allowances on top. Accepting
       an offer alone never activates anything — this code only runs from a
       paid invoice (or an offer an operator explicitly marked zero-cost). */
    const offer = await one("select * from custom_offers where payment_id = $1", [payment.id]);
    if (!offer) throw new Error("The custom offer on this payment no longer exists.");

    /* The subscription's custom_offer_id is the idempotency marker: an offer
       is applied to an account exactly once, whether this call comes from the
       first verification, a retried webhook, a customer opening a paid
       invoice, an operator repairing it, or the boot-time backfill. A paid
       offer that never reached the account is applied now rather than being
       skipped as "already paid". */
    const applied = await one(
      "select 1 from subscriptions where user_id = $1 and custom_offer_id = $2",
      [payment.user_id, offer.id]
    );
    const claimed = !applied;

    if (claimed) {
      const offerTerms = customOfferTerms(offer);

      if (offer.billing_period === "one-off") {
        oneOffEngagement = true;
        await applyOneOffOffer(payment, offer, offerTerms);
      } else {
        await provisionCustomPlanSubscription(payment.user_id, offer, offerTerms);
      }

    }

    /* The offer and its request reach their final state even when the account
       already carried the agreement, so a repair never leaves a paid offer
       looking accepted-but-unpaid. */
    await query(
      `update custom_offers
          set status = 'paid', responded_at = coalesce(responded_at, now()), updated_at = now()
        where id = $1`,
      [offer.id]
    );
    await query("update custom_requests set status = 'approved', updated_at = now() where id = $1", [
      offer.request_id,
    ]);
  } else if (kind === "upgrade") {
    const planId = payment.target_plan_id || payment.plan_id;
    const plan = await one("select * from plans where id = $1", [planId]);
    if (!plan) throw new Error("The plan on this payment no longer exists.");

    /* A payment can belong to an account whose subscription row is missing
       (for example a brand-new registration that has never loaded the
       dashboard, or a row removed by the one-time unpaid-plan repair). The
       verification must still provision the subscription for the payer, not
       silently mark the invoice paid without a plan. */
    await ensureSubscriptionRow(payment.user_id, plan.id);

    // Read the current subscription state to compute the carried-forward balance.
    const before = await one(
      "select credits_used, monthly_credits_used, bonus_credits, plan_id, current_period_end from subscriptions where user_id = $1",
      [payment.user_id]
    );
    const oldPlanId = before?.plan_id || payment.plan_id;
    const oldPlan = await one("select * from plans where id = $1", [oldPlanId]);
    const oldAllowance = oldPlan && !oldPlan.unlimited_credits && oldPlan.custom === false
      ? Number(oldPlan.credit_limit || 0)
      : 0;
    const creditsUsed = Number(before?.credits_used || 0);
    const bonusCredits = Number(before?.bonus_credits || 0);

    // Upgrade rule: preserve the customer's existing available balance and add
    // the FULL new plan allowance. Available = planAllowance - credits_used + bonus.
    // After upgrade: new_available = old_available + new_plan_allowance.
    // To achieve this with the existing formula (new_available = new_allowance -
    // new_credits_used + bonus), we set new_credits_used = credits_used - old_allowance.
    // A negative credits_used represents unused monthly credits carried forward
    // from the old plan. monthly_credits_used resets to 0 for the new plan.
    /* The unused part of the old allowance becomes explicit carried-forward
       balance instead of a negative usage counter, so reports never show
       negative use. The available balance is exactly the same. */
    const positiveUsed = Math.max(0, creditsUsed);
    const unusedOldAllowance = oldAllowance > 0 ? Math.max(0, oldAllowance - positiveUsed) : 0;
    const newCreditsUsed = Math.max(0, positiveUsed - oldAllowance);

    /* Only the invoice that actually moves the account performs the upgrade.
       Repairing an upgrade that was already applied finds the plan in place
       and adds nothing, so its credits are never granted twice. */
    /* An upgrade inside a running period keeps that period's end. When the
       period has already ended, the customer is paying the full new plan price
       for a new period, so a fresh 30 days starts now instead of gaining a
       single day for a month's money. */
    const moved = await one(
      `update subscriptions
          set plan_id = $2,
              status = 'active',
              cancel_at_period_end = false,
              period_start_at = case
                when current_period_end is null or current_period_end <= now() then now()
                else period_start_at
              end,
              current_period_end = case
                when current_period_end is null or current_period_end <= now()
                  then now() + interval '30 days'
                else greatest(current_period_end, now() + interval '1 day')
              end,
                            credits_used = $3::numeric,
              carried_forward_credits = coalesce(carried_forward_credits, 0) + $4::numeric,
              monthly_credits_used = 0,
              updated_at = now()
        where user_id = $1 and plan_id is distinct from $2
        returning credits_used, monthly_credits_used, bonus_credits`,

      [payment.user_id, plan.id, newCreditsUsed, unusedOldAllowance]
    );

    // Record the upgrade allocation as a monthly_allocation transaction.
    const newAllowance = plan.unlimited_credits || plan.custom
      ? 0
      : Number(plan.credit_limit || 0);
    if (moved && newAllowance > 0) {
      const after = await one(
        "select credits_used, monthly_credits_used, bonus_credits from subscriptions where user_id = $1",
        [payment.user_id]
      );
      const balanceAfter = Number(after?.credits_used || 0) + Number(after?.bonus_credits || 0);
      await recordCreditTransaction(payment.user_id, "monthly_allocation", newAllowance, balanceAfter, {
        planId: plan.id,
        periodStart: new Date().toISOString(),
        periodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        paymentId: payment.id,
        note: `Plan upgrade to ${plan.name}: ${newAllowance.toLocaleString()} credits added to existing balance. Carried forward ${oldAllowance.toLocaleString()} unused credits from ${oldPlan?.name || oldPlanId}. Total available: ${balanceAfter.toLocaleString()} credits.`,
      });
    }
  } else {
    const plan = await one("select * from plans where id = $1", [payment.plan_id]);
    if (!plan) throw new Error("The plan on this payment no longer exists.");

    /* The invoice is the authority: whichever account pays, verification
       creates its missing subscription row first. Newly registered accounts
       (and accounts whose unpaid row was removed before an operator verified
       the transfer) must never end up with a paid invoice and no plan. */
    await ensureSubscriptionRow(payment.user_id, plan.id);

    /* Read the current state before the renewal so we can record what expired. */
    const before = await one(
      "select credits_used, monthly_credits_used, bonus_credits, plan_id, current_period_end from subscriptions where user_id = $1",
      [payment.user_id]
    );
    const oldPlanId = before?.plan_id || payment.plan_id;
    const oldPlan = await one("select * from plans where id = $1", [oldPlanId]);
    const oldAllowance = oldPlan && !oldPlan.unlimited_credits && oldPlan.custom === false
      ? Number(oldPlan.credit_limit || 0)
      : 0;
    /* Determine whether we can safely distinguish monthly from purchased
       consumption. Three cases:

       1. monthly_credits_used > 0: freshly tracked account. The separate
          counter tells us exactly how much monthly consumption happened.
          Safe to reset only monthly_credits_used and subtract that amount
          from the combined credits_used.

       2. monthly_credits_used = 0 AND bonus_credits = 0: the account has
          no purchased credits, so every credit consumed must be monthly.
          Safe to reset credits_used entirely.

       3. monthly_credits_used = 0 AND bonus_credits > 0 AND credits_used > 0:
          migrated account with purchased credits and unknown breakdown.
          We cannot tell which consumption was monthly vs purchased. The
          conservative rule is to NEVER reset credits_used here — doing so
          could restore purchased credits the customer already consumed.
          Instead we keep the historical balance, record a migration_hold
          transaction, and allocate the new monthly allowance as a fresh
          addition without resetting the old counter. The customer keeps
          their current total; the new monthly allowance is added on top.
          An admin can reconcile manually from the credit-transactions audit
          trail once ai_usage_events or credit_purchases make the breakdown
          possible.

       4. monthly_credits_used = 0 AND credits_used = 0: nothing to reset.
          Fresh account or account that never used credits. Allocate normally. */
    const rawMonthlyUsed = Number(before?.monthly_credits_used || 0);
    const bonusCredits = Number(before?.bonus_credits || 0);
    const totalUsed = Number(before?.credits_used || 0);
    const hasPurchased = bonusCredits > 0;
    // Migration-hold: monthly_credits_used was never tracked (pre-migration),
    // purchased credits exist, and there is consumption to account for.
    // When monthly_credits_used = 0 and bonus_credits > 0 and credits_used > 0,
    // we cannot distinguish monthly from purchased consumption. The conservative
    // rule: hold the balance and do not reset. This never restores purchased
    // credits.
    //
    // If monthly_credits_used > 0, the separate counter tells us the breakdown
    // and normal reset is safe. If bonus_credits = 0, all consumption is monthly
    // (no purchased credits to protect). If credits_used = 0, nothing to reset.
    const hasUnknownConsumption = rawMonthlyUsed === 0 && hasPurchased && totalUsed > 0;

    if (hasUnknownConsumption) {
      // Case 3: cannot distinguish. Do NOT reset credits_used.
      // Allocate the new monthly allowance without resetting the old counter.
      const newAllowance = plan.unlimited_credits || plan.custom
        ? 0
        : Number(plan.credit_limit || 0);

      await query(
        `update subscriptions
            set plan_id = $2, status = 'active', cancel_at_period_end = false,
                current_period_end = now() + interval '30 days',
                period_start_at = now(),
                tokens_used = 0,
                monthly_credits_used = 0,
                migration_held = true,
                spending_used = 0,
                updated_at = now()
          where user_id = $1`,
        [payment.user_id, plan.id]
      );

      // Record that we held the historical balance due to unknown breakdown.
      await recordCreditTransaction(payment.user_id, "monthly_expiry",
        0,
        totalUsed + bonusCredits,
        {
          planId: oldPlanId,
          periodStart: before?.current_period_end ? new Date(before.current_period_end).getTime() - 30 * 24 * 60 * 60 * 1000 : null,
          periodEnd: before?.current_period_end || null,
          paymentId: payment.id,
          note: `Monthly credits expired (migration hold): historical credits_used=${totalUsed.toLocaleString()}, bonus_credits=${bonusCredits.toLocaleString()}. Breakdown unknown — balance held to protect purchased credits. New allowance allocated separately. Contact support for reconciliation if ai_usage_events or credit_purchases can reconstruct the split.`,
        }
      );

      if (newAllowance > 0) {
        // Record the allocation but DO NOT add it to credits_used or make it
        // available yet. The historical balance is held because we cannot
        // distinguish monthly from purchased consumption. Making the new
        // allowance available here could let the customer use credits they
        // may not actually have (if historical consumption included purchased
        // credits that we would incorrectly restore).
        //
        // The creditBreakdown for this account will show:
        //   monthlyRemaining = 0 (no new allowance available until reconciled)
        //   purchasedRemaining = max(0, bonus - credits_used) (conservative)
        //
        // An admin can reconcile manually using ai_usage_events and
        // credit_purchases to reconstruct the monthly/purchased split,
        // then update monthly_credits_used accordingly.
        const after = await one("select credits_used, bonus_credits from subscriptions where user_id = $1", [payment.user_id]);
        const heldBalance = Number(after?.credits_used || 0) + Number(after?.bonus_credits || 0);
        await recordCreditTransaction(payment.user_id, "monthly_allocation",
          newAllowance,
          heldBalance,
          {
            planId: plan.id,
            periodStart: new Date().toISOString(),
            periodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            paymentId: payment.id,
            note: `New monthly allowance allocated but HELD for reconciliation: ${newAllowance.toLocaleString()} credits (plan: ${plan.name}). Historical balance held: ${totalUsed.toLocaleString()} credits_used + ${bonusCredits.toLocaleString()} bonus_credits = ${heldBalance.toLocaleString()} total. Breakdown unknown — monthly_credits_used is 0 and purchased credits exist. Contact support to reconcile using ai_usage_events and credit_purchases, then set monthly_credits_used to release the new allowance.`,
          }
        );
      }
    } else {
      // Cases 1, 2, 4: safe to reset.
      const oldMonthlyUsed = oldAllowance > 0
        ? Math.min(rawMonthlyUsed > 0 ? rawMonthlyUsed : totalUsed, oldAllowance)
        : 0;
      const oldMonthlyUnused = oldAllowance > 0 ? Math.max(0, oldAllowance - oldMonthlyUsed) : 0;
      const oldTotalBalance = totalUsed + bonusCredits;

      await query(
        `update subscriptions
            set plan_id = $2, status = 'active', cancel_at_period_end = false,
                current_period_end = now() + interval '30 days',
                period_start_at = now(),
                tokens_used = 0,
                monthly_credits_used = 0,
                credits_used = greatest(0, coalesce(credits_used, 0) - $3::numeric),
                spending_used = 0,
                updated_at = now()
          where user_id = $1`,
        [payment.user_id, plan.id, oldMonthlyUsed]
      );

      if (oldAllowance > 0) {
        const after = await one(
          "select credits_used, monthly_credits_used, bonus_credits from subscriptions where user_id = $1",
          [payment.user_id]
        );
        const newTotalBalance = Number(after?.credits_used || 0) + Number(after?.bonus_credits || 0);
        const newAllowance = plan.unlimited_credits || plan.custom
          ? 0
          : Number(plan.credit_limit || 0);

        const expiredAmount = -(oldMonthlyUsed + oldMonthlyUnused);
        await recordCreditTransaction(payment.user_id, "monthly_expiry",
          expiredAmount,
          newTotalBalance,
          {
            planId: oldPlanId,
            periodStart: before?.current_period_end ? new Date(before.current_period_end).getTime() - 30 * 24 * 60 * 60 * 1000 : null,
            periodEnd: before?.current_period_end || null,
            paymentId: payment.id,
            note: `Monthly credits expired: ${oldMonthlyUsed.toLocaleString()} used, ${oldMonthlyUnused.toLocaleString()} unused (plan: ${oldPlan?.name || oldPlanId}). Purchased credits preserved: ${Math.max(0, bonusCredits - Math.max(0, totalUsed - oldMonthlyUsed)).toLocaleString()} remaining.`,
          }
        );

        if (newAllowance > 0) {
          const balanceAfter = Number(after?.credits_used || 0) + Number(after?.bonus_credits || 0);
          await recordCreditTransaction(payment.user_id, "monthly_allocation",
            newAllowance,
            balanceAfter,
            {
              planId: plan.id,
              periodStart: new Date().toISOString(),
              periodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
              paymentId: payment.id,
              note: `New monthly allowance allocated: ${newAllowance.toLocaleString()} credits (plan: ${plan.name})`,
            }
          );
        }
      }
    }
  }

  /* A verified plan payment activates Website AI and all other AI features for
     the subscription. Newly registered customers and admin-created accounts
     start with ai_enabled = false; the first verified payment flips it on.
     Credit-pack purchases do not change service access on their own. */
  if (kind !== "credits" && !oneOffEngagement) {
    await unblockService(payment.user_id, "website_ai");
    await query(
      `update subscriptions set ai_enabled = true, updated_at = now() where user_id = $1`,
      [payment.user_id]
    );
  }

  /* A repair only re-applies missing entitlements to an invoice that is
     already paid: its verification date, operator and audit trail stay as they
     were, and no second confirmation is sent. */
  if (repair) return payment;

  const planRow = await one("select underlying_cost from plans where id = $1", [
    payment.target_plan_id || payment.plan_id,
  ]);
  const updated = await one(
    `update payments
        set status = 'paid',
            method = case when $2::text = '' then method else $2::text end,
            verified_at = now(),
            verified_by = $3::uuid,
            rejected_reason = '',
            underlying_cost = $4
      where id = $1
      returning *`,
    [payment.id, method, verifiedBy, planRow?.underlying_cost ?? null]
  );
  /* Only the request that actually moved the invoice to paid announces it, so
     a duplicate webhook or a double click never sends a second confirmation. */
  if (updated) await notifyPaymentConfirmed({ payment, kind }).catch(() => {});
  return updated || payment;
}

/* ---------- invoices that are paid but were never applied ---------- */

/* Whether a paid invoice still owes the customer its entitlements. The checks
   are deliberately conservative: "missing" is only reported when the account
   carries no evidence that the invoice was ever applied, so a repair can never
   invent a second paid period or grant the same credits twice. */
export async function paymentEntitlementMissing(payment) {
  const kind = payment.kind || "plan";
  const subscription = await one("select * from subscriptions where user_id = $1", [
    payment.user_id,
  ]);

  if (kind === "credits") {
    const purchase = await one("select id from credit_purchases where payment_id = $1", [payment.id]);
    return !purchase;
  }

  /* The subscription's custom_offer_id records which agreement is in force.
     An offer that is on the account has been applied; an offer that a newer
     agreement replaced must never overwrite it. */
  if (kind === "custom") {
    const offer = await one("select * from custom_offers where payment_id = $1", [payment.id]);
    if (!offer) return false;
    if (!subscription) return true;
    if (subscription.custom_offer_id === offer.id) return false;
    if (subscription.custom_offer_id) {
      const appliedOffer = await one("select created_at from custom_offers where id = $1", [
        subscription.custom_offer_id,
      ]);
      if (appliedOffer && new Date(appliedOffer.created_at) > new Date(offer.created_at)) return false;
    }
    return !(await hasLaterPaidInvoice(payment));
  }

  /* A paid period that is still running was bought by an invoice that was
     applied. Repair is for accounts that never got what they paid for. */
  if (await subscriptionIsPaid(subscription)) return false;

  /* A lapsed account is never re-granted a paid period by an old invoice.
     Re-applying one opens a fresh 30 days from today, so expired plans came
     back as active whenever a stale paid invoice was repaired. If the invoice
     was verified more than a month ago, its own month has already been served
     and it must not create another one. */
  const paidAt = payment.verified_at || payment.created_at;
  if (
    subscription &&
    (subscription.status === "expired" || subscription.status === "past_due") &&
    paidAt
  ) {
    const servedUntil = new Date(paidAt).getTime() + 30 * 24 * 60 * 60 * 1000;
    if (servedUntil <= Date.now()) return false;
  }

  if (kind === "upgrade") {
    const target = payment.target_plan_id || payment.plan_id;
    if (subscription?.plan_id === target) return false;
    return !(await hasLaterPaidInvoice(payment));
  }

  /* A plan invoice is repaired only when nothing shows it was ever applied:
     no credit movement recorded against it and no billing period that began
     when it was verified. An account that lapsed after a paid period therefore
     keeps its history instead of gaining a free month. */
  const allocated = await one(
    "select 1 from credit_transactions where user_id = $1 and payment_id = $2 limit 1",
    [payment.user_id, payment.id]
  );
  if (allocated) return false;
  if (subscription?.period_start_at && payment.verified_at) {
    const started = new Date(subscription.period_start_at).getTime();
    const verified = new Date(payment.verified_at).getTime();
    if (started >= verified - 5 * 60 * 1000) return false;
  }
  return !(await hasLaterPaidInvoice(payment));
}

/* A later paid invoice owns the account's current state, so repairing an older
   one would overwrite what the customer bought after it. */
async function hasLaterPaidInvoice(payment) {
  const later = await one(
    `select 1 from payments
      where user_id = $1 and id <> $2 and status = 'paid'
        and coalesce(kind, 'plan') in ('plan', 'upgrade', 'custom')
        and coalesce(verified_at, created_at) > coalesce($3::timestamptz, created_at)
      limit 1`,
    [payment.user_id, payment.id, payment.verified_at]
  );
  return Boolean(later);
}

/* Re-applies a paid invoice whose entitlements never reached the account. Used
   when an operator verifies a payment the provider had already marked paid,
   when the customer opens a paid invoice, and by the boot-time backfill, so a
   customer who paid before the fix is corrected without paying again. */
export async function repairPaidPayment(payment, options = {}) {
  if (payment.status !== "paid") return { applied: false, reason: "not-paid" };
  if (!(await paymentEntitlementMissing(payment))) return { applied: false, reason: "applied" };
  await applyPaidInvoice(payment, { ...options, repair: true });
  return { applied: true, reason: "repaired" };
}

/* One confirmation to the customer and one to every administrator, after the
   payment has been independently verified. Deduplicated in the database. */
async function notifyPaymentConfirmed({ payment, kind }) {
  const plan = await one("select name from plans where id = $1", [
    payment.target_plan_id || payment.plan_id,
  ]).catch(() => null);
  const planName = plan?.name || payment.plan_id || "your plan";
  const amount = `${payment.currency || "USD"} ${Number(payment.amount || 0).toFixed(2)}`;

  /* The operator alert goes through the shared helper, so a webhook and the
     admin Verify button behave the same and a replay is silent. */
  await notifyAdministrators({
    key: `payment:${payment.id}`,
    kind: "payment",
    level: "success",
    title: "Payment received",
    body: `${amount} confirmed for ${planName}.`,
    link: "/admin?tab=payments",
    emailSubject: `Payment received — ${amount}`,
    emailText: `A verified payment of ${amount} was received for ${planName}. Reference: ${payment.reference || payment.id}.`,
    pushBody: `Payment received: ${amount}.`,
    tag: `sbd-admin-payment-${payment.id}`,
  });

  /* The customer confirmation is separate: a failure here must not stop the
     operator alert above. */
  try {
    const what =
      kind === "credits"
        ? `${Number(payment.credit_amount || 0).toLocaleString("en-GB")} additional SBD AI credits`
        : kind === "upgrade"
          ? `your upgrade to the ${planName} plan`
          : `the ${planName} plan`;
    /* The confirmation belongs to the paying customer, so it goes to their
       registered account address — never the business support inbox, which is
       where the operator's own alerts go. */
    const customer = await one("select email from users where id = $1", [payment.user_id]);
    const paidOn = new Date(payment.verified_at || Date.now()).toISOString().slice(0, 10);
    const reference = payment.reference || payment.id;

    await createNotification({
      userId: payment.user_id,
      kind: "payment",
      level: "success",
      title: kind === "credits" ? "Extra credits added" : "Payment confirmed",
      body: `We verified your payment of ${amount}. ${what} is active now.`,
      link: kind === "credits" ? "/dashboard?tab=usage" : "/dashboard?tab=subscriptions",
      dedupeKey: `payment-confirmed:${payment.id}`,
      emailTo: customer?.email || "",
      emailSubject: `Payment confirmed — ${amount}`,
      emailText: [
        `We verified your payment of ${amount}.`,
        `Transaction reference: ${reference}`,
        `Payment date: ${paidOn}`,
        `Payment status: Paid`,
        `${what.charAt(0).toUpperCase() + what.slice(1)} is active now.`,
        "Unused plan credits end with the plan. Purchased credits stay.",
        "You can open the receipt and your balances in the dashboard.",
      ].join("\n"),
      pushBody: `Payment confirmed: ${amount}.`,
      tag: `sbd-payment-${payment.id}`,
    });
  } catch (error) {
    console.error(`[payments] customer confirmation failed: ${error.message}`);
  }
}

/* Provider verification. The reference, currency and amount must all match the
   invoice the customer was shown. Anything else is refused — a payment in a
   different currency or for a different amount never activates a plan. */
export function checkProviderPayment(payment, data) {
  const currency = String(data?.currency || "").toUpperCase();
  const expectedCurrency = String(payment.payment_currency || payment.currency || "USD").toUpperCase();
  const paidMinor = Number(data?.amount);
  const expectedMinor = toMinorUnits(payment.local_amount ?? payment.amount, expectedCurrency);

  if (String(payment.reference || "") && String(data?.reference || "") && data.reference !== payment.reference) {
    return { ok: false, code: "REFERENCE_MISMATCH", error: "The payment reference does not match this invoice. Nothing was activated; the SBD team will reconcile it." };
  }
  if (currency && currency !== expectedCurrency) {
    return {
      ok: false,
      code: "CURRENCY_MISMATCH",
      error: `The provider charged ${currency} but this invoice is in ${expectedCurrency}. Nothing was activated; the SBD team will reconcile it.`,
    };
  }
  if (!Number.isFinite(paidMinor) || Math.abs(paidMinor - expectedMinor) > 1) {
    return {
      ok: false,
      code: "AMOUNT_MISMATCH",
      error: "The amount paid does not match this invoice. Nothing was activated; message us on WhatsApp (+234 906 392 4288) so we can check it.",
    };
  }
  return { ok: true };
}
