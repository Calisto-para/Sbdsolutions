import { query, one } from "./db.js";
import { isServiceBlocked } from "./cancellation.js";

/* Every account sits on a plan. The row is created on first use so older
   accounts keep working without a migration step of their own. */
export const DEFAULT_PLAN = "starter";

/* Token usage tracking. Each plan has a monthly token allowance; when the
   customer runs out the account is suspended until the period renews or they
   upgrade. The real per-token price is never shown to customers.

   This file also tracks the new SBD AI credit allowance and the internal
   OpenAI dollar spending cap. The credit allowance is what customers see
   ($1 actual OpenAI cost = 1,000 SBD AI credits). The dollar spending cap
   is internal and separate, so a single account can be stopped by either
   limit independently. */
export async function addTokenUsage(userId, tokens) {
  await query(
    `update subscriptions
       set tokens_used = greatest(0, tokens_used + $2), updated_at = now()
     where user_id = $1`,
    [userId, tokens]
  );
}

/* SBD AI credits. The monthly credit allowance is per plan and is what
   customers see in the dashboard. $1 of actual OpenAI API cost is converted
   to 1,000 SBD AI credits, so fractional usage is accumulated accurately and
   individual API requests are never rounded upward. */
export async function creditsUsed(userId) {
  const sub = await one("select * from subscriptions where user_id = $1", [userId]);
  return sub ? Number(sub.credits_used || 0) : 0;
}

export async function recordCreditUsage(userId, deltaCredits) {
  await query(
    `update subscriptions
       set credits_used = greatest(0, (coalesce(credits_used, 0) + $2)),
           updated_at = now()
     where user_id = $1`,
    [userId, deltaCredits]
  );
}

export async function resetCreditUsage(userId) {
  await query(
    `update subscriptions set credits_used = 0, updated_at = now() where user_id = $1`,
    [userId]
  );
}

/* Credit deduction order: monthly plan credits are consumed first, then
   purchased credits. `monthly_credits_used` tracks monthly consumption
   separately, so the breakdown does not depend on the combined counter and
   survives renewal without losing purchased-credit consumption history.
   `credits_used` is the combined consumption counter (not including the
   current period's allocated allowance).

   Migration-hold case: when monthly_credits_used is 0, bonus_credits > 0,
   and credits_used > 0, the account has historical consumption that cannot
   be broken down (pre-migration) and purchased credits. The renewal allocates
   a new monthly allowance but it is HELD — not made available — until an
   admin reconciles the breakdown using ai_usage_events and credit_purchases.
   The held allowance does not increase credits_used. The customer's available
   balance is conservatively calculated from purchased credits only.

   `credits_used` is always consumption, never including the current
   allocation. After a normal renewal, credits_used = (old - monthlyUsed),
   which is the purchased consumption only (or 0 if all was monthly). */
export function creditBreakdown(plan, subscription) {
  const purchased = Math.max(0, Number(subscription?.bonus_credits || 0));
  // credits_used can be negative after an upgrade that carries forward unused
  // monthly credits from the old plan. Do not clamp to zero — the negative value
  // represents net unused credits that increase the available balance.
  const used = Number(subscription?.credits_used || 0);
  // monthly_credits_used is reset to 0 on upgrade; it tracks only the current
  // period's monthly consumption and is always >= 0.
  const monthlyUsed = Math.max(0, Number(subscription?.monthly_credits_used || 0));
  /* Carried-forward credits are an explicit balance now. Rows written before
     that column existed stored them as a negative credits_used; both forms
     count, so an old balance is never lost. */
  const explicitCarried = Math.max(0, Number(subscription?.carried_forward_credits || 0));
  const unlimited = Boolean(plan?.unlimited_credits);
  const planAllowance = unlimited
    ? null
    : Math.max(0, Number(plan?.credit_limit || 0));
  /* Unused monthly credits carried forward by an upgrade are stored as a
     negative credits_used. They are real available balance, never a negative
     consumption figure, so the dashboard reports them separately. */
  const carriedForward = explicitCarried + Math.max(0, -used);
  const consumed = Math.max(0, used);
  if (planAllowance == null) {
    return {
      planAllowance: null,
      purchased,
      used,
      consumed,
      carriedForward,
      monthlyUsed: 0,
      purchasedUsed: 0,
      monthlyRemaining: null,
      purchasedRemaining: purchased,
      remaining: null,
    };
  }
  // Migration-hold detection: the account was flagged as migration-held
  // (monthly_credits_used was never tracked pre-migration, purchased credits
  // exist, and the historical breakdown cannot be established). When
  // migration_held = true, the new allowance is held for reconciliation.
  //
  // If migration_held is not set (normal account or post-normal-renewal),
  // use the breakdown from monthly_credits_used directly. If monthly_credits_used
  // is 0 but migration_held is false, this is a normal post-renewal state where
  // the monthly counter was reset and only purchased consumption remains.
  const migrationHold = Boolean(subscription?.migration_held) || (monthlyUsed === 0 && purchased > 0 && used >= purchased);
  const effectiveMonthlyUsed = migrationHold ? 0 : Math.min(monthlyUsed, planAllowance);
  // When used is negative (carried-forward unused credits from an upgrade),
  // purchasedUsed is 0 — the negative used represents unused monthly credits,
  // not purchased consumption.
  const purchasedUsed = migrationHold
    ? Math.min(Math.max(0, used), purchased)  /* conservative: only positive used eats purchased */
    : Math.max(0, used - effectiveMonthlyUsed);
  const monthlyRemaining = migrationHold
    ? 0  /* new allowance held for reconciliation — not available until reconciled */
    : Math.max(0, planAllowance - effectiveMonthlyUsed);
  return {
    planAllowance,
    purchased,
    used,
    /* What this period actually consumed (never negative), and the unused
       monthly credits an upgrade carried into this period. */
    consumed,
    carriedForward,
    monthlyUsed: effectiveMonthlyUsed,
    purchasedUsed,
    monthlyRemaining,
    purchasedRemaining: Math.max(0, purchased - purchasedUsed),
    remaining:     migrationHold
      ? Math.max(0, purchased - purchasedUsed) + carriedForward  /* only purchased plus carried available */
      : Math.max(0, planAllowance + purchased + carriedForward - consumed),
  };
}

/* The agreed terms of an active one-off custom engagement, if there is one.
   One-off offers are paid engagements: they grant credits once and can raise
   the agent/staff allowance for the agreed period, without replacing the
   customer's recurring plan or resetting their credits. */
export async function oneOffTerms(subscription) {
  const terms = subscription?.custom_offer_terms;
  if (!terms || typeof terms !== "object" || !terms.offerId) return null;
  /* An agreement the operator manually ended has no live terms. */
  const offer = await one(
    `select ended_at from custom_offers where id = $1`,
    [terms.offerId]
  );
  if (offer?.ended_at) return null;
  return terms;
}

/* The end of one agreement, judged from the agreement itself. */
export const OFFER_END_SQL = `coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days')`;

/* The plan id an agreement provisions. Kept in step with plan-expiry.js. */
export const planIdForOfferId = (offerId) =>
  `custom-${String(offerId).replace(/-/g, "").slice(0, 12)}`;

/* Every custom agreement that is live right now: paid, activated, not closed
   by an operator, and still inside its own agreed term. This is the list the
   account reads as a union with its standard plan. */
export async function liveCustomOffers(userId) {
  if (!userId) return [];
  return query(
    `select o.*, ${OFFER_END_SQL} as ends_at
       from custom_offers o join custom_requests r on r.id = o.request_id
      where r.user_id = $1
        and o.status = 'paid'
        and o.ended_at is null
        and o.activated_at is not null
        and ${OFFER_END_SQL} > now()
      order by ends_at asc`,
    [userId]
  );
}

/* Seats and services from custom agreements that are NOT the plan in force.
   When a custom plan is the subscription's active plan its own plan row
   already supplies its seats and credits, so counting its offer again would
   double them. Every other live agreement adds to the standard plan. */
export async function concurrentAgreementTotals(userId, subscription) {
  if (!userId) return { agents: 0, staff: 0, count: 0, endsAt: null, offers: [] };
  const offers = await liveCustomOffers(userId);
  const pointerPlan = subscription?.plan_id || "";
  /* Only a custom plan that is the plan in force supplies its seats through
     the plan row. A standard plan is not any agreement, so every agreement
     adds to it. */
  const others = offers.filter(
    (offer) =>
      planIdForOfferId(offer.id) !== pointerPlan &&
      offer.billing_period !== "one-off"
  );
  return {
    agents: others.reduce(
      (total, offer) => total + Math.max(0, Number(offer.assistant_limit ?? offer.website_limit ?? 0)),
      0
    ),
    staff: others.reduce((total, offer) => total + Math.max(0, Number(offer.staff_allowance || 0)), 0),
    count: others.length,
    endsAt: others.length ? others[others.length - 1].ends_at : null,
    offers: others,
  };
}

/* Whether the account has any paid entitlement right now: its standard plan
   row, or one live custom agreement. A standard plan and agreements are
   independent; either one alone is enough. */
export async function accountHasPaidAccess(userId, subscription = null) {
  if (!userId) return false;
  /* An operator deactivation is a full stop, including agreements that still
     have time. The row and credits stay; services do not. */
  const account = await one("select suspended_at from users where id = $1", [userId]);
  if (account?.suspended_at) return false;
  const sub = subscription || (await one("select * from subscriptions where user_id = $1", [userId]));
  if (await subscriptionIsPaid(sub)) return true;
  return (await liveCustomOffers(userId)).length > 0;
}

/* Every paid one-off engagement that has not been closed and still has time,
   with the agent and support seats it agreed. Engagements are summed rather
   than replaced: a customer who agreed 15 agents and later adds 2 more has
   17. Each ends at its own agreed moment. */
export async function activeOneOffTotals(userId) {
  if (!userId) return { agents: 0, staff: 0, count: 0, endsAt: null };
  const row = await one(
    `select count(*)::int as count,
            coalesce(sum(greatest(0, coalesce(o.assistant_limit, o.website_limit, 0))), 0)::int as agents,
            coalesce(sum(greatest(0, coalesce(o.staff_allowance, 0))), 0)::int as staff,
            max(${OFFER_END_SQL}) as ends_at
       from custom_offers o
       join custom_requests r on r.id = o.request_id
      where r.user_id = $1
        and o.status = 'paid'
        and o.billing_period = 'one-off'
        and o.ended_at is null
        and ${OFFER_END_SQL} > now()`,
    [userId]
  );
  return {
    agents: Number(row?.agents || 0),
    staff: Number(row?.staff || 0),
    count: Number(row?.count || 0),
    endsAt: row?.ends_at || null,
  };
}

/* The effective monthly allowance is the plan's credits plus any extra credits
   the customer bought. Purchased credits are tracked separately
   (subscriptions.bonus_credits), never folded into the plan figure, and a
   renewal resets only the plan part. */
export function totalCreditAllowance(plan, subscription) {
  if (!plan) return null;
  const bonus = Math.max(0, Number(subscription?.bonus_credits || 0));
  /* Only a plan explicitly marked unlimited may skip the credit gate. A
     custom plan without a stated allowance gets zero credits, never an
     implicit unlimited balance. */
  const carried = Math.max(0, Number(subscription?.carried_forward_credits || 0));
  if (plan.unlimited_credits) return null;
  if (plan.custom) return Math.max(0, Number(plan.credit_limit || 0)) + bonus + carried;
  /* A standard plan with no stated credit limit keeps its previous
     no-limit behaviour. Carried-forward credits only add to a real limit. */
  if (!plan.credit_limit || plan.credit_limit <= 0) return null;
  return Number(plan.credit_limit) + bonus + carried;
}

export async function checkCreditLimit(userId) {
  const { subscription, plan } = await currentPlan(userId);
  if (!plan || !subscription) return "";
  /* A lapsed period grants no credits and may not spend the stored balance:
     the plan's due time is the end of its credit allowance too. This gate is
     inside the credit check itself, so no AI route can keep charging a card
     that has expired by skipping the subscription check. */
  if (!(await accountHasPaidAccess(userId, subscription))) {
    return "Your plan's paid period has ended and no custom agreement is live, so AI features and credits are paused. Renew or choose a plan in Subscription to continue. Your purchased credits are kept.";
  }
  /* A live agreement on its own grants only its own credits, held in the
     extra-credit balance. It must never lend the standard plan's monthly
     allowance, because that plan is not paid. */
  const standardPaid = await subscriptionIsPaid(subscription);
  const allowance = standardPaid
    ? totalCreditAllowance(plan, subscription)
    : Math.max(0, Number(subscription?.bonus_credits || 0)) +
      Math.max(0, Number(subscription?.carried_forward_credits || 0));
  if (allowance == null) return ""; /* enterprise: no limit */
  // credits_used can be negative after an upgrade that carried forward unused
  // monthly credits from the old plan. A negative value means the customer has
  // more available than the current plan allowance — never block them.
  const creditsUsed = Number(subscription.credits_used || 0);
  const monthlyUsed = Number(subscription.monthly_credits_used || 0);
  const bonusCredits = Number(subscription.bonus_credits || 0);
  const planAllowance = plan.unlimited_credits ? null : Math.max(0, Number(plan?.credit_limit || 0));

  // Migration-hold: monthly_credits_used was never tracked (pre-migration),
  // purchased credits exist, and credits_used (if positive) meets or exceeds
  // the purchased balance. Negative credits_used after an upgrade is not
  // migration-hold — it is a known carried-forward balance.
  const migrationHold = !creditsUsed >= 0
    ? false  // negative: carried-forward from upgrade, not migration-hold
    : monthlyUsed === 0 && bonusCredits > 0 && creditsUsed >= bonusCredits;

  if (migrationHold) {
    const purchasedRemaining = Math.max(0, bonusCredits - Math.min(creditsUsed, bonusCredits));
    if (purchasedRemaining <= 0) {
      return `You have reached your monthly AI credit limit (${allowance.toLocaleString("en-GB")} credits on the ${plan.name} plan). Your recent renewal could not automatically release the new allowance because your historical credit usage cannot be broken down into monthly and purchased consumption. Please contact support so we can reconcile your account using your usage history and credit purchases, and release your new allowance.`;
    }
    return "";
  }

  if (creditsUsed >= allowance) {
    return `You have reached your monthly AI credit limit (${allowance.toLocaleString("en-GB")} credits on the ${plan.name} plan). Upgrade your subscription or purchase additional credits to continue.`;
  }
  return "";
}

/* Internal OpenAI dollar spending cap. This is separate from the customer-
   facing credit allowance. It is enforced against the plan's underlying cost
   so the business never spends more on OpenAI than the plan's internal
   monthly figure for that customer. */
export async function spendingUsed(userId) {
  const sub = await one("select * from subscriptions where user_id = $1", [userId]);
  return sub ? Number(sub.spending_used || 0) : 0;
}

export async function recordSpending(userId, deltaDollars) {
  await query(
    `update subscriptions
       set spending_used = greatest(0, (coalesce(spending_used, 0) + $2)),
           updated_at = now()
     where user_id = $1`,
    [userId, deltaDollars]
  );
}

export async function resetSpendingUsage(userId) {
  await query(
    `update subscriptions set spending_used = 0, updated_at = now() where user_id = $1`,
    [userId]
  );
}

export function spendingLimitFor(plan) {
  if (!plan) return null;
  if (plan.custom) return null; /* enterprise: agreed cap */
  return Number(plan.underlying_cost || 0);
}

export async function checkSpendingLimit(userId) {
  const { plan } = await currentPlan(userId);
  const sub = await one("select * from subscriptions where user_id = $1", [userId]);
  if (!plan || !sub) return "";
  const cap = spendingLimitFor(plan);
  if (!cap || cap <= 0) return ""; /* enterprise: no cap */
  if ((sub.spending_used || 0) >= cap) {
    return `This month's OpenAI spending on your ${plan.name} plan has reached the internal monthly limit. Renew or upgrade to keep using AI features.`;
  }
  return "";
}

/* Read the token counts out of an OpenAI `usage` object. OpenAI reports
   cached prompt tokens under `prompt_tokens_details.cached_tokens` (older
   shapes put them at the top level), cache writes under
   `prompt_tokens_details.cache_write_tokens`, and reasoning tokens inside
   `completion_tokens_details.reasoning_tokens` — reasoning tokens are already
   part of `completion_tokens`, so they are reported but never added twice. */
export function normalizedUsage(usage = {}) {
  const promptDetails = usage.prompt_tokens_details || {};
  const completionDetails = usage.completion_tokens_details || {};
  const count = (value) => {
    const parsed = Number(value ?? 0);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  };
  const promptTokens = count(usage.prompt_tokens ?? usage.input_tokens);
  const completionTokens = count(usage.completion_tokens ?? usage.output_tokens);
  const cachedTokens = Math.min(promptTokens, count(promptDetails.cached_tokens ?? usage.cached_tokens));
  const cacheWriteTokens = Math.min(
    Math.max(0, promptTokens - cachedTokens),
    count(promptDetails.cache_write_tokens ?? usage.cache_write_tokens)
  );
  const reasoningTokens = Math.min(
    completionTokens,
    count(completionDetails.reasoning_tokens ?? usage.reasoning_tokens)
  );
  return { promptTokens, completionTokens, cachedTokens, cacheWriteTokens, reasoningTokens };
}

/* Convert a real OpenAI usage object into the actual dollars it cost, using
   the verified prices for the model that answered the request. Every token
   category is priced separately: fresh input, cached input, cache writes and
   output. A long-context tier, when the model publishes one, applies to the
   whole request once its prompt passes the threshold. */
export function costInDollars(usage, prices) {
  if (!usage || !prices) return 0;
  const { promptTokens, completionTokens, cachedTokens, cacheWriteTokens } = normalizedUsage(usage);
  if (promptTokens + completionTokens <= 0) return 0;

  const long = prices.longContext;
  const tier = long && promptTokens > Number(long.threshold || 272000) ? long : null;
  const inputRate = Number(tier ? tier.input : prices.inputPricePerM);
  const cachedRate = Number(tier ? tier.cachedInput : prices.cachedInputPricePerM);
  const outputRate = Number(tier ? tier.output : prices.outputPricePerM);
  const writeRate = Number(
    (tier && tier.cacheWrite != null ? tier.cacheWrite : prices.cacheWritePricePerM) ?? 0
  );
  if (![inputRate, cachedRate, outputRate].every(Number.isFinite)) return 0;

  const freshPromptTokens = Math.max(0, promptTokens - cachedTokens - cacheWriteTokens);
  const inputCost = (freshPromptTokens / 1_000_000) * inputRate;
  const cachedCost = (cachedTokens / 1_000_000) * cachedRate;
  const writeCost = (cacheWriteTokens / 1_000_000) * (Number.isFinite(writeRate) ? writeRate : 0);
  const outputCost = (completionTokens / 1_000_000) * outputRate;
  return inputCost + cachedCost + writeCost + outputCost;
}

/* Add one completed request's real cost to the account in a single UPDATE, so
   concurrent requests cannot lose an increment or push a balance past its
   limit. Monthly plan credits are consumed first; purchased credits are
   consumed only once monthly credits are exhausted.

   `monthly_credits_used` tracks monthly consumption separately so renewal
   can reset only the monthly counter without losing purchased-credit
   consumption history. `credits_used` remains the combined total for
   backward compatibility with existing balance checks.

   `least()` clamps at the combined allowance: a customer can reach exactly
   their limit, never exceed it, and can never go negative. */
/* Take consumed extra credits from the agreement grant that owns them, oldest
   grant first. `credits_remaining` is each offer's own figure, so an expiry
   withdraws only what is still left of THAT offer. Purchased packs have no
   grant row and are never reduced by this function.

   Recurring custom agreements are included too. They previously kept their
   full `credits_remaining` after spending, so ending one withdrew credits the
   customer had already used, which could take purchased credits. */
async function consumeOfferGrants(userId, amount) {
  let left = Math.max(0, Number(amount) || 0);
  if (left <= 0) return;
  const grants = await query(
    `select o.id, o.credits_remaining
       from custom_offers o join custom_requests r on r.id = o.request_id
      where r.user_id = $1
        and o.status = 'paid' and o.ended_at is null
        and o.credits_remaining is not null and o.credits_remaining > 0
      order by coalesce(o.activated_at, o.responded_at, o.created_at) asc`,
    [userId]
  );
  for (const grant of grants) {
    if (left <= 0) break;
    const take = Math.min(left, Number(grant.credits_remaining));
    if (take <= 0) continue;
    await query(
      `update custom_offers
          set credits_remaining = greatest(0, credits_remaining - $2::numeric),
              updated_at = now()
        where id = $1`,
      [grant.id, take]
    );
    left -= take;
  }
}

export async function chargeAiUsage(userId, dollars) {
  if (!Number.isFinite(dollars) || dollars <= 0) return null;
  const credits = creditsFor(dollars);
  const before = await one(
    `select s.monthly_credits_used, s.status, s.current_period_end, p.credit_limit
       from subscriptions s join plans p on p.id = s.plan_id
      where s.user_id = $1`,
    [userId]
  );
  /* A live agreement without a paid standard plan may spend only its own
     grant, never a monthly allowance it does not pay for. */
  const standardPaid = await subscriptionIsPaid(before);
  const planCap = standardPaid ? "coalesce(p.credit_limit, 1e18)" : "0";
  const result = await one(
    `update subscriptions s
        set monthly_credits_used = least(
              ${planCap},
              coalesce(s.monthly_credits_used, 0) + least($2::numeric, greatest(0, ${planCap} - coalesce(s.monthly_credits_used, 0)))
            ),
            credits_used = least(
              ${planCap} + greatest(0, coalesce(s.bonus_credits, 0))
                + greatest(0, coalesce(s.carried_forward_credits, 0)),
              coalesce(s.credits_used, 0) + $2::numeric
            ),
            spending_used = least(coalesce(p.underlying_cost, 1e18), coalesce(s.spending_used, 0) + $3::numeric),
            updated_at = now()
       from plans p
      where s.user_id = $1 and p.id = s.plan_id
      returning s.credits_used, s.spending_used, s.bonus_credits, s.monthly_credits_used,
                p.credit_limit, p.underlying_cost, p.custom`,
    [userId, credits, dollars]
  );
  /* How much of this use went past the plan's monthly credits, i.e. came from
     the extra bucket (purchased packs and one-off grants). */
  const monthlyRoom = Math.max(
    0,
    Number(before?.credit_limit || 0) - Number(before?.monthly_credits_used || 0)
  );
  const fromExtra = Math.max(0, Number(credits) - monthlyRoom);
  if (fromExtra > 0) await consumeOfferGrants(userId, fromExtra).catch(() => {});
  return result;
}

/* Thrown when the account has used its monthly SBD AI credits or reached its
   internal API spending cap. 402 is deliberate: it asks the customer to
   renew or upgrade, and it does not sign them out of the dashboard. */
export class AiAllowanceError extends Error {
  constructor(message, code = "CREDITS_EXHAUSTED") {
    super(message);
    this.status = 402;
    this.code = code;
  }
}

/* Pre-flight gate for every billable AI call. It runs before OpenAI is asked
   anything, so an exhausted account stops making chargeable requests instead
   of being served one more answer it cannot pay for. */
export async function aiAllowanceError(userId) {
  const creditError = await checkCreditLimit(userId);
  if (creditError) return { message: creditError, code: "CREDITS_EXHAUSTED" };
  const spendError = await checkSpendingLimit(userId);
  if (spendError) return { message: spendError, code: "SPENDING_LIMIT" };
  return null;
}

/* The published credit rate: $0.01 of actual OpenAI API cost = 10 SBD AI
   credits, i.e. $1 = 1,000 credits. The result stays fractional so usage is
   accumulated accurately and a request is never rounded up. */
export const CREDITS_PER_DOLLAR = 1000;
export const CREDITS_PER_CENT = CREDITS_PER_DOLLAR / 100;

export function creditsFor(dollars) {
  return dollars * CREDITS_PER_DOLLAR;
}

/* One server-side decision about whether an account's *subscription* currently
   entitles it to an AI service. Every AI route and the public widget call this,
   so an unpaid, expired, cancelled, admin-deactivated or inactive subscription
   is refused even when the browser is bypassed. Credits are checked separately.

   A scheduled cancellation keeps working until current_period_end: the status
   is 'canceled' but the paid period has not ended yet. Immediate cancellation
   blocks the specific service, which is checked here as well. */
export async function subscriptionEntitlement(userId, service = "website_ai") {
  if (!userId) {
    return { ok: false, code: "SUBSCRIPTION_INACTIVE", message: "An active subscription is required to use the AI service." };
  }
  const sub = await one(
    "select status, cancel_at_period_end, current_period_end, blocked_services, ai_enabled from subscriptions where user_id = $1",
    [userId]
  );
  if (!sub) {
    return {
      ok: false,
      code: "SUBSCRIPTION_INACTIVE",
      message: "This service is not active. An active subscription is required to use the AI service. Choose a plan in Subscription to get started.",
    };
  }
  /* Deactivation stops everything, even a live custom agreement. */
  const account = await one("select suspended_at from users where id = $1", [userId]);
  if (account?.suspended_at) {
    return {
      ok: false,
      code: "ACCOUNT_DEACTIVATED",
      message:
        "This service is not active because the account has been deactivated by the operator. The owner can reactivate it from the admin panel.",
    };
  }
  if (service && (await isServiceBlocked(userId, service))) {
    return {
      ok: false,
      code: "SERVICE_CANCELED",
      message: `This ${service === "website_ai" ? "Website AI Assistant" : "AI service"} has been cancelled. You can reactivate it from your dashboard at any time. Your existing configuration and conversation history are preserved.`,
    };
  }
  /* A standard plan and a custom agreement are independent entitlements.
     The standard row decides its own access; a live agreement grants access
     even when the standard row is unpaid or lapsed, and the other way round. */
  const rowPaid = await subscriptionIsPaid(sub);
  if (!rowPaid) {
    const live = await liveCustomOffers(userId);
    if (live.length === 0) {
      return {
        ok: false,
        code: "SUBSCRIPTION_INACTIVE",
        message:
          "Your subscription is not active. AI features need a verified, paid subscription or custom agreement for the current period. Renew or reactivate in Subscription to continue. Your data is preserved.",
      };
    }
    return { ok: true };
  }
  /* Newly registered customers and accounts created by an administrator have
     Website AI disabled until their subscription payment is verified. This
     gate is separate from the paid-period check so an unpaid account can
     never reach OpenAI even if its subscription row exists. An agreement that
     is live is its own payment proof and is handled above. */
  if (!sub.ai_enabled) {
    return {
      ok: false,
      code: "AI_DISABLED",
      message:
        "Website AI is not available yet. Your subscription payment needs to be verified before AI features can be used. Complete a payment in Subscription to activate your AI assistant, website chatbot and other AI tools.",
    };
  }
  return { ok: true };
}

/* Shared helper: check whether the account behind an AI request is even
   allowed to call OpenAI. Used by both dashboard and widget routes so the
   checks stay in one place.

   This checks:
   1. The plan exists and is not a custom enterprise plan (self-serve only)
   2. The subscription is paid and inside its billing period (or a scheduled
      cancellation has not reached its effective date yet), and the specific
      AI service has not been cancelled
   3. The customer hasn't been credit/spending limited

   For website widget requests, the service is SERVICE_WEBSITE_AI.
   For WhatsApp requests, the service is SERVICE_WHATSAPP_AI. */
export async function requireActiveAiAccount(userId, service = "website_ai") {
  const { plan } = await currentPlan(userId);
  if (!plan) {
    throw new Error("No plan found for this account.");
  }
  /* A custom plan is a real paid entitlement: it carries its own credit
     allowance (or an operator-assigned one for Enterprise), so it must be
     usable by the AI routes. A verified custom payment activates the plan and
     the same subscription/credit checks below apply to it. */

  /* Subscription state first: unpaid, expired, cancelled or deactivated
     accounts must not reach the credit logic at all. */
  const entitlement = await subscriptionEntitlement(userId, service);
  if (!entitlement.ok) throw new AiAllowanceError(entitlement.message, entitlement.code);

  const blocked = await aiAllowanceError(userId);
  if (blocked) throw new AiAllowanceError(blocked.message, blocked.code);
}

export async function resetTokenUsage(userId) {
  await query(
    `update subscriptions set tokens_used = 0, updated_at = now() where user_id = $1`,
    [userId]
  );
}

export async function checkTokenLimit(userId) {
  const { plan } = await currentPlan(userId);
  const sub = await one("select * from subscriptions where user_id = $1", [userId]);
  if (!plan || !sub) return "";
  if (plan.token_limit <= 0) return ""; /* enterprise: no token limit */
  if (sub.tokens_used >= plan.token_limit) {
    return `Your ${plan.token_limit.toLocaleString("en-GB")}-token monthly allowance on the ${plan.name} plan is used up. Renew or upgrade to keep using AI features.`;
  }
  return "";
}

export async function suspendForTokenExhaustion(userId, planName) {
  await query(
    `update users
       set suspended_at = now(),
           suspended_reason = $2,
           updated_at = now()
     where id = $1`,
    [userId, `Token allowance (${planName} plan, ${plan.tokenLimit?.toLocaleString('en-GB') ?? 'N/A'} tokens) exhausted — renew or upgrade to continue.`]
  );
}

/* A subscription only grants paid allowances while its status is active (or
   scheduled to cancel) AND its paid period has not ended. Registration, a
   pending invoice and an expired period are all unpaid: they must never lend
   agent seats, staff seats or AI access.

   This applies to every plan, including a custom agreement. The subscription's
   due time is stamped from the agreement's agreed term, so a custom plan ends
   at the same moment a standard plan does. The old exemption that kept a
   custom plan alive after its term was the reason a lapsed agreement still
   served AI and seats. */
export async function subscriptionIsPaid(subscription) {
  if (!subscription) return false;
  const paidStatus =
    subscription.status === "active" || subscription.status === "canceled";
  if (!paidStatus) return false;
  if (!subscription.current_period_end) return false;
  if (new Date(subscription.current_period_end) > new Date()) return true;
  /* A row that sits on a custom agreement is judged by that agreement's own
     term. While the agreement still has time, its plan, credits and seats
     stay in force; the agreement sweep ends it at its agreed date. */
  const planRow = subscription.plan_id
    ? await one("select custom, custom_request_id from plans where id = $1", [subscription.plan_id])
    : null;
  if (!(planRow?.custom || planRow?.custom_request_id)) return false;
  return (await liveCustomOffers(subscription.user_id)).length > 0;
}

/* Whether the subscription row sits on a custom plan. Used to tell the two
   data paths apart; it never bypasses the paid-period check. */
export async function subscriptionPlanIsCustom(subscription) {
  if (!subscription?.plan_id) return false;
  /* A plan row created by the custom-offer flow before the `custom` flag
     existed still carries custom_request_id. Either mark means the same
     agreement, so an older custom plan is never expired by a term date. */
  const row = await one(
    "select custom, custom_request_id from plans where id = $1",
    [subscription.plan_id]
  );
  return Boolean(row?.custom || row?.custom_request_id);
}

export async function currentPlan(userId) {
  /* A missing row is a new/never-billed account, not a free active plan. The
     row is created explicitly unpaid with AI disabled; only a verified payment
     or an operator grant can activate it. */
  const row = await one(
    `insert into subscriptions (user_id, plan_id, status, ai_enabled)
     values ($1, $2, 'unpaid', false)
     on conflict (user_id) do nothing
     returning *`,
    [userId, DEFAULT_PLAN]
  );
  const subscription =
    row || (await one("select * from subscriptions where user_id = $1", [userId]));
  /* Expiry is applied the moment the period passes: the first read after
     `current_period_end` stores the expired state, instead of waiting for the
     minute sweep. Every plan-aware route goes through this function. A custom
     agreement is judged by the same due time, so a lapsed agreement cannot
     keep its allowances because nobody opened a page. */
  const account = await one("select suspended_at from users where id = $1", [userId]);
  const deactivated = Boolean(account?.suspended_at) || subscription?.status === "deactivated";
  /* A row that sits on a custom agreement is judged by that agreement's own
     term, not by the billing-period column. The agreement sweeps end it at its
     agreed date (or when an operator ends it), so a period date alone must not
     end it early. `agreementLive` says the agreement still has time. */
  let agreementRow = false;
  let agreementLive = false;
  if (subscription?.plan_id) {
    const planFlag = await one(
      "select custom, custom_request_id from plans where id = $1",
      [subscription.plan_id]
    );
    agreementRow = Boolean(planFlag?.custom || planFlag?.custom_request_id);
    agreementLive = agreementRow && (await liveCustomOffers(userId)).length > 0;
  }
  const periodEnded =
    Boolean(subscription?.current_period_end) &&
    new Date(subscription.current_period_end) <= new Date();
  if (
    subscription &&
    !deactivated &&
    !agreementRow &&
    (subscription.status === "active" || subscription.status === "canceled") &&
    periodEnded
  ) {
    /* The stored period collapses to the subscription period end. */
    let endMs = null;
    if (periodEnded && subscription.current_period_end) {
      endMs = new Date(subscription.current_period_end).getTime();
    }
    await query(
      `update subscriptions
          set status = 'expired', cancel_at_period_end = false,
              current_period_end = $2::timestamptz, updated_at = now()
        where user_id = $1`,
      [userId, endMs != null ? new Date(endMs).toISOString() : null]
    );
    subscription.status = "expired";
    subscription.cancel_at_period_end = false;
    if (endMs != null) subscription.current_period_end = new Date(endMs);
  }
  /* Backfill ai_enabled for existing subscriptions that are paid/active.
     Newly created subscriptions default to false; the first verified payment
     sets it to true. This keeps older accounts working without a separate
     migration pass. */
  if (subscription && !subscription.ai_enabled && !deactivated) {
    const paid =
      subscription.status === "paid"
        ? true
        : await subscriptionIsPaid(subscription);
    if (paid) {
      await query(
        `update subscriptions set ai_enabled = true, updated_at = now() where user_id = $1`,
        [userId]
      );
      const refreshed = await one("select * from subscriptions where user_id = $1", [userId]);
      if (refreshed) subscription.ai_enabled = Boolean(refreshed.ai_enabled);
    }
  }
  const storedPlan = await one("select * from plans where id = $1", [subscription.plan_id]);
  const fallback = await one("select * from plans where id = $1", [DEFAULT_PLAN]);

  /* A custom plan is only in force while the subscription is active and its
     paid period has not ended. Once it expires or is cancelled, every caller
     of currentPlan() sees the standard fallback plan, so no allowance can leak
     past the paid period. The stored custom plan is kept for history. */
  const customActive = Boolean(
    !deactivated &&
      storedPlan?.custom &&
      storedPlan.custom_request_id &&
      ((await subscriptionIsPaid(subscription)) || agreementLive)
  );
  /* A lapsed standard plan is not the plan in force any more. The report and
     the usage screen show the unpaid Starter state, while `storedPlan` keeps
     the old row for history. Nothing from Starter is granted: access is still
     refused by subscriptionIsPaid() and accountHasPaidAccess(). */
  const paidNow = !deactivated && (await subscriptionIsPaid(subscription));
  const plan =
    deactivated
      ? fallback
      : storedPlan?.custom && storedPlan.custom_request_id && !customActive
        ? fallback
        : paidNow || customActive
          ? storedPlan || fallback
          : fallback;
  return { subscription, plan, storedPlan, customActive };
}

export async function usageFor(userId) {
  const row = await one(
    `select
       (select count(*)::int from assistants where user_id = $1) as assistants,
       (select count(*)::int from conversations where user_id = $1 and created_at >= date_trunc('month', now())) as conversations,
       (select count(*)::int
          from messages m
          join conversations c on c.id = m.conversation_id
         where c.user_id = $1 and m.role = 'user' and m.created_at >= date_trunc('month', now())) as messages,
       /* Monthly customer allowance counts each person once, however many
          conversations or messages they send. A person is identified by the
          stable visitor id the widget keeps in the browser, then by a known
          email or phone, and only an anonymous legacy chat falls back to the
          conversation itself. */
       (select count(distinct coalesce(
                 nullif(c.visitor_key, ''),
                 nullif(c.visitor_email, ''),
                 nullif(c.visitor_phone, ''),
                 c.id::text
               ))::int
          from conversations c
          join messages m on m.conversation_id = c.id
         where c.user_id = $1
           and m.role = 'user'
           and m.created_at >= date_trunc('month', now())) as customers,
       (select count(*)::int from leads where user_id = $1) as leads`,
    [userId]
  );
  return row;
}

/* Record a credit balance movement for audit. `credits` is signed: positive
   for allocations/additions, negative for deductions/expirations. `balanceAfter`
   is the total combined balance (credits_used + bonus_credits) after the change.
   For monthly expiry/allocation pairs, the expiry records the old monthly balance
   going to zero and the allocation records the new allowance appearing. */
export async function recordCreditTransaction(userId, type, credits, balanceAfter, options = {}) {
  await query(
    `insert into credit_transactions (user_id, type, credits, balance_after, plan_id, period_start, period_end, payment_id, usage_event_id, note)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      userId,
      type,
      credits,
      balanceAfter,
      options.planId || null,
      options.periodStart || null,
      options.periodEnd || null,
      options.paymentId || null,
      options.usageEventId || null,
      options.note || '',
    ]
  );
}

/* Effective AI agent allowance from the plan row itself. Standard plans use
   their own limit; Enterprise must be given an explicit allowance by an
   operator. One-off engagement seats are not here: they are summed from every
   active engagement by activeOneOffTotals() so buying a second engagement
   adds to the first instead of replacing or double-counting it. A carrier
   plan row created for an engagement deliberately contributes zero. */
export function assistantLimitFor(plan, subscription) {
  if (!plan) return 0;
  if (plan.one_off_carrier) return 0;
  if (plan.custom) {
    const own = Math.max(0, Number(plan.assistant_limit || 0));
    if (own > 0) return own;
    const assigned = subscription?.agent_allowance;
    return assigned == null ? 0 : Math.max(0, Number(assigned));
  }
  return Math.max(0, Number(plan.assistant_limit || 0));
}

export async function agentUsage(userId) {
  const { subscription, plan } = await currentPlan(userId);
  const counted = await one("select count(*)::int as used from assistants where user_id = $1", [userId]);
  const used = Number(counted?.used || 0);
  /* Agent seats are part of a paid plan. An unpaid or lapsed subscription has
     zero seats, whatever plan id its pending row carries. Existing agents are
     still counted and listed; nothing is deleted. */
  const planActive = await accountHasPaidAccess(userId, subscription);
  const standardPaid = await subscriptionIsPaid(subscription);
  const extras = planActive
    ? await activeOneOffTotals(userId)
    : { agents: 0, staff: 0, count: 0, endsAt: null };
  const concurrent = planActive
    ? await concurrentAgreementTotals(userId, subscription)
    : { agents: 0, staff: 0, count: 0 };
  const limit = planActive
    ? (standardPaid ? assistantLimitFor(plan, subscription) : 0) +
      extras.agents +
      concurrent.agents
    : 0;
  const custom = Boolean(plan?.custom);
  return {
    used,
    limit,
    remaining: Math.max(0, limit - used),
    canCreate: planActive && used < limit,
    planId: plan?.id || "",
    planName: plan?.name || "Starter",
    planActive,
    requiresPlan: !planActive,
    custom,
    /* Enterprise with no allowance configured yet. */
    allowancePending: planActive && custom && subscription?.agent_allowance == null,
  };
}

const shape = (plan) =>
  plan
    ? {
        id: plan.id,
        name: plan.name,
        price: Number(plan.price),
        currency: plan.currency,
        assistantLimit: plan.assistant_limit,
        staffLimit: plan.staff_limit ?? null,
        messageLimit: plan.message_limit,
        tokenLimit: plan.token_limit ?? 0,
        creditLimit: plan.unlimited_credits ? null : Number(plan.credit_limit || 0),
        features: Array.isArray(plan.features) ? plan.features : [],
        custom: Boolean(plan.custom),
        billingNote: plan.billing_note || "",
        tokenPriceHidden: Boolean(plan.token_price_hidden),
        underlyingCost: plan.underlying_cost ? Number(plan.underlying_cost) : null,
      }
    : null;

export async function subscriptionSummary(userId) {
  const { subscription, plan } = await currentPlan(userId);
  const usage = await usageFor(userId);
  const staffCount = await one(
    `select count(*)::int as count from staff_members
      where owner_id = $1 and status in ('invited', 'active')`,
    [userId]
  );
  /* An unpaid period is not active, whatever the status column still says.
     This is what makes a lapsed custom agreement fall back to the standard
     plan instead of keeping its allowances. */
  const active = await accountHasPaidAccess(userId, subscription);
  const standardPaid = await subscriptionIsPaid(subscription);
  /* Seats are only available on a paid period or a live agreement. Active
     one-off engagements add their agreed agents, and a custom agreement that
     runs alongside the standard plan adds its own agents and staff. The
     standard plan's own seats count only while its paid period is open. */
  const extras = active
    ? await activeOneOffTotals(userId)
    : { agents: 0, staff: 0, count: 0, endsAt: null };
  const concurrent = active
    ? await concurrentAgreementTotals(userId, subscription)
    : { agents: 0, staff: 0, count: 0, offers: [] };
  const agentLimit = active
    ? (standardPaid ? assistantLimitFor(plan, subscription) : 0) +
      extras.agents +
      concurrent.agents
    : 0;
  const liveAgreements = active ? await liveCustomOffers(userId) : [];
  /* Monthly plan credits live only inside the paid period. An expired period
     therefore reports no unused monthly allowance; purchased credits are a
     separate balance and are kept. */
  const breakdown = creditBreakdown(plan, subscription);
  const purchasedCredits = Math.max(0, Number(subscription.bonus_credits || 0));
  const agreed = await oneOffTerms(subscription);
  const planStaffLimit = plan?.one_off_carrier
    ? null
    : plan?.custom
      ? plan.staff_limit ?? subscription.staff_allowance ?? null
      : plan?.staff_limit ?? null;
  /* The standard plan's own staff seats count only while its paid period is
     open. Live agreements add their own agreed seats for their own term. */
  const staffLimit = active
    ? planStaffLimit == null && extras.staff + concurrent.staff === 0
      ? null
      : Number(standardPaid ? planStaffLimit || 0 : 0) + extras.staff + concurrent.staff
    : 0;
  return {
    planId: plan?.id || subscription.plan_id,
    storedPlanId: subscription.plan_id,
    customActive: Boolean(plan?.custom && plan.custom_request_id),
    customExpiresAt: plan?.custom ? subscription.current_period_end : null,
    aiEnabled: active,
    plan: shape(plan),
    status: subscription.status,
    active,
    planActive: active,
    /* True when the paid period ended without a renewal. The plan id is kept
       so the customer can renew the same plan at the same price. */
    expired: Boolean(
      !active &&
        subscription.current_period_end &&
        new Date(subscription.current_period_end) <= new Date()
    ),
    cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
    /* Sent with every summary so the dashboard can show a cancelled service,
       offer reactivation and pause AI controls. It used to be returned only by
       the cancel/reactivate responses, so a reload lost it. */
    blockedServices: Array.isArray(subscription.blocked_services) ? subscription.blocked_services : [],
    autoRenew: Boolean(subscription.auto_renew),
    renewalMethodSaved: Boolean(subscription.renewal_authorization),
    startedAt: subscription.started_at,
    currentPeriodEnd: subscription.current_period_end,
    usage: {
      assistants: usage.assistants,
      conversations: usage.conversations,
      messages: usage.messages,
      customers: usage.customers,
      leads: usage.leads,
      assistantLimit: agentLimit,
      agentAllowance: subscription.agent_allowance ?? null,
      staffLimit,
      staffAllowance: subscription.staff_allowance ?? null,
      staffUsed: Number(staffCount?.count || 0),
      concurrentAgents: concurrent.agents,
      concurrentStaff: concurrent.staff,
      agentRemaining: Math.max(0, agentLimit - usage.assistants),
      canCreateAgent: active && usage.assistants < agentLimit,
      planCustom: Boolean(plan?.custom && plan.custom_request_id),
      customerLimit: plan?.message_limit ?? 50,
      messageLimit: plan?.message_limit ?? 50,
      tokensUsed: subscription.tokens_used ?? 0,
      tokenLimit: plan?.token_limit ?? 0,
      creditsUsed: Number(subscription.credits_used || 0),
      /* extra credits bought on top of the plan, kept separate on purpose */
      bonusCredits: Number(subscription.bonus_credits || 0),
      planCredits: active && standardPaid ? breakdown.planAllowance : 0,
      creditLimit: active
        ? standardPaid
          ? totalCreditAllowance(plan, subscription)
          : purchasedCredits
        : purchasedCredits,
      creditsRemaining: active
        ? standardPaid
          ? breakdown.remaining
          : breakdown.purchasedRemaining
        : breakdown.purchasedRemaining,
      monthlyCreditsRemaining: active && standardPaid ? breakdown.monthlyRemaining : 0,
      purchasedCreditsRemaining: breakdown.purchasedRemaining,
      spendingUsed: subscription.spending_used ?? 0,
      spendingLimit: (!plan?.custom && Number(plan.underlying_cost || 0)) || null,
      customRequestId: plan?.custom_request_id || null,
      /* The active one-off agreement (if any), so the dashboard can show the
         agreed allowances alongside the recurring plan. */
      customOffer: agreed,
      /* Every live custom agreement with its own start, end, credits and
         services. A standard plan can run beside them at the same time. */
      agreements: liveAgreements.map((offer) => ({
        id: offer.id,
        name: offer.name,
        billingPeriod: offer.billing_period,
        startsAt: offer.activated_at,
        endsAt: offer.ends_at,
        creditsRemaining: offer.credits_remaining == null ? null : Number(offer.credits_remaining),
        agents: Math.max(0, Number(offer.assistant_limit ?? offer.website_limit ?? 0)),
        staff: Math.max(0, Number(offer.staff_allowance || 0)),
        features: String(offer.included_features || "")
          .split(/[,\n]/)
          .map((line) => line.trim())
          .filter(Boolean),
      })),
      /* Access is the union of the standard plan and every live agreement. */
      features: Array.from(
        new Set([
          ...(Array.isArray(plan?.features) ? plan.features : []),
          ...liveAgreements.flatMap((offer) =>
            String(offer.included_features || "")
              .split(/[,\n]/)
              .map((line) => line.trim())
              .filter(Boolean)
          ),
        ])
      ),
      carriedForwardCredits: breakdown.carriedForward,
    },
  };
}

/* Used before accepting a visitor message. Returns an error string when the
   plan's monthly allowance is used up, otherwise an empty string.

   Visitor messages are counted for the business owner's plan (the owner of
   the widget/assistant being chatting with), so a busy widget is charged to
   the business's monthly visitor-message allowance, not to the visitor. */
/* Website AI answers are never blocked by a count of unique visitors. The only
   usage gate is the SBD AI credit allowance (requireActiveAiAccount / 
   aiAllowanceError above). WhatsApp keeps its own separate allowance system. */
export async function assistantAllowanceError(userId) {
  const usage = await agentUsage(userId);
  if (usage.canCreate) return "";
  /* No paid plan yet: this is not a plan limit, so ask for the purchase rather
     than telling the customer they have used up a nonexistent seat. */
  if (!usage.planActive) {
    return "Your account does not have an active plan yet. Choose a plan in Subscription and complete payment before creating an AI agent.";
  }
  if (usage.custom && usage.allowancePending) {
    return "Your Enterprise account does not have an AI agent allowance yet. Contact support so we can assign one to your account.";
  }
  return `You have reached the maximum number of AI agents allowed on your current plan (${usage.used} of ${usage.limit}). Upgrade your subscription to create additional AI agents.`;
}
