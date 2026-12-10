import { accountHasPaidAccess, currentPlan } from "./plans.js";

/* One answer to "may this account use paid services right now?".

   It is true only while a standard plan is inside its paid period, or a custom
   agreement still has time. Purchased credits alone do not switch services on;
   they stay in the balance for when a plan is active again. */
export const ACCOUNT_INACTIVE_MESSAGE =
  "This account's plan has ended and no custom agreement is active. AI replies, human support and the other paid services are paused. The owner can renew or ask us to activate a plan to turn everything back on. Existing data and purchased credits are kept.";

export async function accountServiceState(userId) {
  const { subscription, plan } = await currentPlan(userId);
  const access = Boolean(userId) && (await accountHasPaidAccess(userId, subscription));
  return { access, subscription, plan };
}

/* Express middleware for routes that must not move an expired account forward.
   Reads are not blocked by this helper; each router decides which methods to
   guard, so a customer can still see their account and payment history. */
export async function requireActiveAccount(req, res, next) {
  try {
    const state = await accountServiceState(req.user?.id);
    if (!state.access) {
      return res.status(403).json({ error: ACCOUNT_INACTIVE_MESSAGE, code: "SUBSCRIPTION_INACTIVE" });
    }
    req.accountService = state;
    next();
  } catch (error) {
    next(error);
  }
}

/* Only guard methods that change something. A GET keeps working so the owner
   can read history and reach the renewal screen. */
export function guardWritesOnActiveAccount(req, res, next) {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
  return requireActiveAccount(req, res, next);
}
