import { one } from "./db.js";
import { accountHasPaidAccess, currentPlan } from "./plans.js";

export const ACCOUNT_DEACTIVATED_CODE = "ACCOUNT_DEACTIVATED";

/* One answer to "may this account use paid services right now?".

   It is true only while a standard plan is inside its paid period, or a custom
   agreement still has time. Purchased credits alone do not switch services on;
   they stay in the balance for when a plan is active again. */
export const ACCOUNT_INACTIVE_MESSAGE =
  "This service is not active. The account owner can renew or ask us to activate a plan to turn the AI agent, human support and the other paid services back on. Existing data and purchased credits are kept.";

export const ACCOUNT_DEACTIVATED_MESSAGE =
  "This service is not active because the account has been deactivated by the operator. The owner can reactivate it from the admin panel.";

/* One body for every blocked path, so a deactivated account never gets the
   generic expiry wording. */
export function accountBlockedBody(state) {
  return {
    error: state?.deactivated ? ACCOUNT_DEACTIVATED_MESSAGE : ACCOUNT_INACTIVE_MESSAGE,
    code: state?.deactivated ? ACCOUNT_DEACTIVATED_CODE : "SUBSCRIPTION_INACTIVE",
  };
}

export async function accountServiceState(userId) {
  const { subscription, plan } = await currentPlan(userId);
  const access = Boolean(userId) && (await accountHasPaidAccess(userId, subscription));
  const account = userId ? await one("select suspended_at from users where id = $1", [userId]) : null;
  const deactivated = Boolean(account?.suspended_at) || subscription?.status === "deactivated";
  return { access, subscription, plan, deactivated };
}

/* Express middleware for routes that must not move an expired account forward.
   Reads are not blocked by this helper; each router decides which methods to
   guard, so a customer can still see their account and payment history.

   A support representative works under the business owner's plan, not their
   own account. `resolveSupportActor` has already checked that plan and set
   `req.tenantOwnerId`, so the guard reads the business state for a staff
   member. Without this, a representative whose own account has no plan could
   not accept or answer a request even while the business is paid. */
export async function requireActiveAccount(req, res, next) {
  try {
    const state = await accountServiceState(req.tenantOwnerId || req.user?.id);
    if (!state.access) {
      return res.status(403).json(accountBlockedBody(state));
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
