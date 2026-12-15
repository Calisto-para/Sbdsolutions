import express from "express";
import { z } from "zod";
import { query, one } from "../db.js";
import { requireAdmin, publicUser } from "../auth.js";
import { logAudit } from "../audit.js";
import {
  ADMIN_ALERT_TYPES,
  adminNotificationSettings,
  createNotification,
  saveAdminNotificationSettings,
} from "../notify.js";
import { revenueReport, rangeFrom, notificationFeed, markNotificationsRead, integrationStatus } from "../reports.js";
import { mailDiagnostics } from "../mail-check.js";
import { sendTestEmail } from "../mail.js";
import { complete, aiStatus } from "../ai.js";
import { env } from "../env.js";
import { activatePayment, customEngagementTerm, paymentEntitlementMissing, paymentView, repairPaidPayment } from "../payments.js";
import { creditBreakdown, subscriptionEntitlement } from "../plans.js";
import { unblockService } from "../cancellation.js";
import { findService, startingPrice } from "../../shared/project-services.js";
import { deactivateAccount, reactivateAccount } from "../account-deactivation.js";
import {
  adminReviewList,
  createProjectReviewInvite,
  setReviewStatus,
} from "../reviews.js";

/* Operator area. Every route is admin-only and answers 404 to anyone else, so
   the area is invisible to clients. */
const router = express.Router();
router.use(requireAdmin);

const searchTerm = (value) => `%${String(value || "").trim().replace(/[%_]/g, "")}%`;

/* Why the assistant is not answering. Operator-only: it reveals the model name
   and the provider's error status, never a key. */
router.post("/ai-test", async (req, res, next) => {
  try {
    const result = await complete({
      system: "Reply with the single word OK.",
      messages: [{ role: "user", content: "ping" }],
    });
    res.json({
      ok: true,
      model: env.openai.model,
      reply: String(result.text || "").slice(0, 40),
      lastFailure: aiStatus.lastFailure,
    });
  } catch (error) {
    res.status(502).json({
      ok: false,
      model: env.openai.model,
      code: error?.code || "",
      status: Number(error?.status || 0) || null,
      message: String(error?.message || "The model did not answer.").slice(0, 300),
      lastFailure: aiStatus.lastFailure,
    });
  }
});

router.get("/", async (req, res, next) => {
  try {
    const totals = await one(
      `select
         (select count(*)::int from users) as users,
         (select count(*)::int from users where email_verified_at is not null) as verified_users,
         (select count(*)::int from users where created_at > now() - interval '7 days') as new_users,
         (select count(*)::int from users where role = 'admin') as admins,
         (select count(*)::int from assistants) as assistants,
         (select count(*)::int from conversations) as conversations,
         (select count(*)::int from messages) as messages,
         (select count(*)::int from knowledge_items) as knowledge_items,
         (select count(*)::int from users where suspended_at is not null) as suspended_users,
         (select count(*)::int from leads) as leads,
         (select count(*)::int from messages where created_at > now() - interval '7 days') as messages_week,
         (select count(*)::int from payments where status = 'pending') as pending_payments`
    );

    const recentUsers = await query(
      `select id, full_name, business_name, email, role, email_verified_at, created_at
         from users
        order by created_at desc
        limit 8`
    );

    const recentConversations = await query(
      `select c.id, c.title, c.updated_at,
              a.name as assistant_name,
              u.full_name, u.email,
              (select count(*)::int from messages m where m.conversation_id = c.id) as message_count
         from conversations c
         join assistants a on a.id = c.assistant_id
         join users u on u.id = c.user_id
        order by c.updated_at desc
        limit 8`
    );

    res.json({
      stats: {
        users: totals.users,
        verifiedUsers: totals.verified_users,
        newUsers: totals.new_users,
        admins: totals.admins,
        assistants: totals.assistants,
        conversations: totals.conversations,
        messages: totals.messages,
        knowledgeItems: totals.knowledge_items,
        suspendedUsers: totals.suspended_users,
        leads: totals.leads,
        messagesThisWeek: totals.messages_week,
        pendingPayments: totals.pending_payments,
      },
      recentUsers: recentUsers.map((row) => ({
        id: row.id,
        fullName: row.full_name,
        businessName: row.business_name,
        email: row.email,
        role: row.role,
        emailVerified: Boolean(row.email_verified_at),
        createdAt: row.created_at,
      })),
      recentConversations: recentConversations.map((row) => ({
        id: row.id,
        title: row.title,
        assistantName: row.assistant_name,
        userName: row.full_name,
        userEmail: row.email,
        messageCount: row.message_count,
        updatedAt: row.updated_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/users", async (req, res, next) => {
  try {
    const q = searchTerm(req.query.q);
    const rows = await query(
      `select u.id, u.full_name, u.business_name, u.email, u.country, u.role,
              u.email_verified_at, u.created_at, u.suspended_at,
              (select count(*)::int from assistants a where a.user_id = u.id) as assistants,
              (select count(*)::int from conversations c where c.user_id = u.id) as conversations
         from users u
        where $1 = '%%'
           or u.full_name ilike $1
           or u.email ilike $1
           or u.business_name ilike $1
        order by u.created_at desc
        limit 50`,
      [q]
    );

    res.json({
      users: rows.map((row) => ({
        id: row.id,
        fullName: row.full_name,
        businessName: row.business_name,
        email: row.email,
        country: row.country,
        role: row.role,
        emailVerified: Boolean(row.email_verified_at),
        suspended: Boolean(row.suspended_at),
        assistants: row.assistants,
        conversations: row.conversations,
        createdAt: row.created_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/users/:id", async (req, res, next) => {
  try {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const user = await one("select * from users where id = $1", [id]);
    if (!user) return res.status(404).json({ error: "Not found." });

    const business = await one("select * from businesses where user_id = $1", [id]);
    const assistants = await query(
      `select a.id, a.name, a.is_active, a.created_at,
              (select count(*)::int from knowledge_items k where k.assistant_id = a.id) as knowledge_items,
              (select count(*)::int from conversations c where c.assistant_id = a.id) as conversations
         from assistants a
        where a.user_id = $1
        order by a.created_at desc`,
      [id]
    );
    const conversations = await query(
      `select c.id, c.title, c.updated_at, a.name as assistant_name,
              (select count(*)::int from messages m where m.conversation_id = c.id) as message_count
         from conversations c
         join assistants a on a.id = c.assistant_id
        where c.user_id = $1
        order by c.updated_at desc
        limit 10`,
      [id]
    );

    const subscription = await one("select * from subscriptions where user_id = $1", [id]);

    const [payments, tickets, usage] = await Promise.all([
      query(
        `select id, amount, currency, status, kind, reference, created_at, verified_at
           from payments where user_id = $1 order by created_at desc limit 12`,
        [id]
      ),
      query(
        `select id, subject, status, priority, created_at from support_tickets
          where user_id = $1 order by created_at desc limit 8`,
        [id]
      ),
      one(
        `select
           (select count(*)::int from conversations where user_id = $1) as conversations,
           (select count(*)::int from leads where user_id = $1) as leads,
           (select count(*)::int from knowledge_items where user_id = $1) as knowledge_items`,
        [id]
      ),
    ]);

    const planRow = subscription?.plan_id
      ? await one("select * from plans where id = $1", [subscription.plan_id])
      : null;
    /* The same credit arithmetic the customer sees, so the operator and the
       customer can never disagree about allocated, used or remaining credits. */
    const credits = planRow && subscription ? creditBreakdown(planRow, subscription) : null;
    const agreedOffer =
      subscription?.custom_offer_id && subscription?.custom_offer_terms
        ? subscription.custom_offer_terms
        : null;

    res.json({
      user: {
        ...publicUser(user),
        country: user.country,
        phone: user.phone,
        createdAt: user.created_at,
      },
      subscription: subscription
        ? {
            planId: subscription.plan_id,
            planName: planRow?.name || "",
            customPlan: Boolean(planRow?.custom && planRow?.custom_request_id),
            creditsAllowance:
              credits == null
                ? null
                : credits.planAllowance == null
                  ? null
                  : credits.planAllowance + credits.purchased + credits.carriedForward,
            /* Website AI has no unique-visitor allowance; WhatsApp limits live
               in their own system and are not shown here. */
            creditsUsed: credits ? credits.consumed : null,
            creditsRemaining: credits ? credits.remaining : null,
            monthlyCreditsRemaining: credits ? credits.monthlyRemaining : null,
            purchasedCreditsRemaining: credits ? credits.purchasedRemaining : null,
            carriedForwardCredits: credits ? credits.carriedForward : 0,
            assistantLimit: planRow ? Number(planRow.assistant_limit || 0) : null,
            /* The active one-off agreement (granted credits and allowances), if
               the customer has one on top of the recurring plan. */
            customOffer: agreedOffer
              ? {
                  id: agreedOffer.offerId || subscription.custom_offer_id,
                  name: agreedOffer.name || "",
                  price: Number(agreedOffer.price || 0),
                  currency: agreedOffer.currency || "USD",
                  creditsGranted: Number(agreedOffer.creditsGranted || 0),
                  assistantLimit: agreedOffer.assistantLimit ?? null,
                  websiteLimit: agreedOffer.websiteLimit ?? null,
                  activatedAt: subscription.custom_offer_activated_at || agreedOffer.activatedAt || null,
                  expiresAt: subscription.custom_offer_expires_at || null,
                }
              : null,
            customActivatedAt: subscription.custom_activated_at || null,
            customPreviousPlanId: subscription.custom_previous_plan_id || null,
            status: subscription.status,
            agentAllowance: subscription.agent_allowance ?? null,
            staffAllowance: subscription.staff_allowance ?? null,
            startedAt: subscription.started_at,
            currentPeriodEnd: subscription.current_period_end,
            cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
            creditsUsed: Number(subscription.credits_used || 0),
            bonusCredits: Number(subscription.bonus_credits || 0),
            autoRenew: Boolean(subscription.auto_renew),
            renewalMethodSaved: Boolean(subscription.renewal_authorization),
            renewalLastError: subscription.renewal_last_error || "",
          }
        : null,
      payments: payments.map((row) => ({
        id: row.id,
        amount: Number(row.amount),
        currency: row.currency,
        status: row.status,
        kind: row.kind || "plan",
        reference: row.reference,
        createdAt: row.created_at,
        verifiedAt: row.verified_at,
      })),
      tickets: tickets.map((row) => ({
        id: row.id,
        subject: row.subject,
        status: row.status,
        priority: row.priority,
        createdAt: row.created_at,
      })),
      usage: {
        conversations: Number(usage?.conversations || 0),
        leads: Number(usage?.leads || 0),
        knowledgeItems: Number(usage?.knowledge_items || 0),
      },
      business: business
        ? {
            name: business.name,
            industry: business.industry,
            website: business.website,
            supportEmail: business.support_email,
            phone: business.phone,
            address: business.address,
            description: business.description,
          }
        : null,
      assistants: assistants.map((row) => ({
        id: row.id,
        name: row.name,
        active: Boolean(row.is_active),
        knowledgeItems: row.knowledge_items,
        conversations: row.conversations,
        createdAt: row.created_at,
      })),
      conversations: conversations.map((row) => ({
        id: row.id,
        title: row.title,
        assistantName: row.assistant_name,
        messageCount: row.message_count,
        updatedAt: row.updated_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.patch("/users/:id", async (req, res, next) => {
  try {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        role: z.enum(["client", "admin"]).optional(),
        suspended: z.boolean().optional(),
        suspendedReason: z.string().trim().max(300).optional(),
        /* Agent allowance assigned to Enterprise accounts (null clears it). */
        agentAllowance: z.number().int().min(0).max(10000).nullable().optional(),
        /* Support-staff seats assigned to Enterprise accounts (null clears). */
        staffAllowance: z.number().int().min(0).max(1000).nullable().optional(),
      })
      .refine(
        (data) =>
          data.role !== undefined ||
          data.suspended !== undefined ||
          data.agentAllowance !== undefined ||
          data.staffAllowance !== undefined,
        { message: "Choose a role, a suspension state, an agent allowance or a staff allowance." }
      )
      .parse(req.body);

    if (id === req.user.id) {
      return res.status(400).json({ error: "You cannot change your own account." });
    }

    /* Suspend/Reactivate in Admin -> Users is the same full stop as the
       Subscriptions status action. One helper owns both paths. */
    let accountAction = null;
    if (body.suspended !== undefined) {
      accountAction = body.suspended
        ? await deactivateAccount(id, { reason: body.suspendedReason || "Suspended by operator" })
        : await reactivateAccount(id);
      if (!accountAction.ok) return res.status(404).json({ error: accountAction.message });
    }

    const updated = await one(
      `update users
          set role = coalesce($2, role),
              suspended_at = case when $3::boolean is null then suspended_at
                                  when $3 then now() else null end,
              suspended_reason = case when $3::boolean is null then suspended_reason
                                      when $3 then $4 else '' end,
              updated_at = now()
        where id = $1
        returning *`,
      [id, body.role ?? null, body.suspended ?? null, body.suspendedReason || ""]
    );
    if (!updated) return res.status(404).json({ error: "Not found." });

    if (body.agentAllowance !== undefined) {
      await query(
        `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end, agent_allowance)
         values ($1, 'starter', 'unpaid', false, now(), $2)
         on conflict (user_id) do update
            set agent_allowance = $2, updated_at = now()`,
        [id, body.agentAllowance]
      );
    }

    if (body.staffAllowance !== undefined) {
      await query(
        `insert into subscriptions (user_id, plan_id, status, ai_enabled, current_period_end, staff_allowance)
         values ($1, 'starter', 'unpaid', false, now(), $2)
         on conflict (user_id) do update
            set staff_allowance = $2, updated_at = now()`,
        [id, body.staffAllowance]
      );
    }

    await logAudit({
      actorId: req.user.id,
      action: body.suspended === undefined ? "account.update" : body.suspended ? "account.suspend" : "account.reactivate",
      target: id,
      meta: {
        role: body.role ?? null,
        suspended: body.suspended ?? null,
        fullServiceStop: body.suspended ?? null,
        agentAllowance: body.agentAllowance ?? null,
        staffAllowance: body.staffAllowance ?? null,
      },
    });

    res.json({
      ok: true,
      user: publicUser(updated),
      agentAllowance: body.agentAllowance,
      staffAllowance: body.staffAllowance,
      message:
        body.staffAllowance !== undefined
          ? body.staffAllowance === null
            ? "Enterprise support-staff allowance cleared."
            : `${updated.full_name} can now invite up to ${body.staffAllowance} support staff.`
          : body.agentAllowance !== undefined
          ? body.agentAllowance === null
            ? "Enterprise agent allowance cleared."
            : `${updated.full_name} can now create up to ${body.agentAllowance} AI agents.`
          : body.suspended === true
            ? `${updated.full_name} is now deactivated. All paid services are stopped; the plan, credits and data are kept.`
            : body.suspended === false
              ? `${updated.full_name} is reactivated. The plan, seats and services are back on.`
              : "Account updated.",
    });
  } catch (error) {
    next(error);
  }
});

/* Payment verification: an operator can confirm a bank transfer (or an online
   payment the provider has not confirmed yet) and that activates the plan. */
router.get("/payments", async (req, res, next) => {
  try {
    const status = ["pending", "paid", "rejected"].includes(String(req.query.status))
      ? String(req.query.status)
      : "";
    const q = searchTerm(req.query.q);
    const rows = await query(
      `select p.*, u.full_name, u.email, pl.name as plan_name
         from payments p
         join users u on u.id = p.user_id
         left join plans pl on pl.id = p.plan_id
        where ($1 = '' or p.status = $1)
          and ($2 = '%%' or u.full_name ilike $2 or u.email ilike $2
               or p.reference ilike $2 or p.note ilike $2)
        order by p.created_at desc
        limit 100`,
      [status, q]
    );

    const totals = await one(
      `select
         (select count(*)::int from payments where status = 'pending') as pending,
         (select count(*)::int from payments where status = 'paid') as paid,
         (select count(*)::int from payments where status = 'rejected') as rejected`
    );

    /* A verified invoice can still be sitting on an account whose plan never
       changed (payments verified before the entitlement fix). The operator
       needs to see that, because it is the difference between "nothing to do"
       and "one click repairs this customer". */
    const payments = await Promise.all(
      rows.map(async (row) => ({
        ...paymentView(row),
        planName: row.plan_name || row.plan_id,
        customerName: row.full_name,
        customerEmail: row.email,
        /* A single unreadable invoice must never take the whole payment list
           down, so a failed check treats the row as up to date and shows no
           repair button rather than breaking the page. */
        entitlementsApplied:
          row.status === "paid"
            ? !(await paymentEntitlementMissing(row).catch(() => false))
            : null,
      }))
    );

    res.json({ payments, totals });
  } catch (error) {
    next(error);
  }
});

/* What verifying THIS invoice will do, before the operator presses Verify.

   The same activation runs automatically from a signed webhook. This view
   shows the target account, the plan or agreement, the money, the term and
   the credits, so the operator confirms the right record and cannot activate
   the wrong customer. Read-only. */
router.get("/payments/:id/preview", async (req, res, next) => {
  try {
    const { id } = z.object({ id: z.string().uuid("That payment reference is not valid.") }).parse(req.params);
    const payment = await one("select * from payments where id = $1", [id]);
    if (!payment) return res.status(404).json({ error: "Payment not found." });
    const user = await one("select id, full_name, email, business_name from users where id = $1", [payment.user_id]);
    const plan = await one("select * from plans where id = $1", [payment.plan_id]);
    const offer = await one("select * from custom_offers where payment_id = $1", [id]);
    const sub = await one("select * from subscriptions where user_id = $1", [payment.user_id]);
    const liveAgreements = await query(
      `select o.name, o.billing_period,
              coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days') as ends_at
         from custom_offers o join custom_requests r on r.id = o.request_id
        where r.user_id = $1 and o.status = 'paid' and o.ended_at is null
          and coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days') > now()`,
      [payment.user_id]
    );

    const kind = payment.kind || "plan";
    /* A one-off engagement uses the same term function as activation, so the
       preview cannot promise different dates from the ones the customer gets. */
    const agreedTerm =
      kind === "custom" && offer && offer.billing_period === "one-off"
        ? customEngagementTerm(offer)
        : null;
    const termDays = agreedTerm
      ? agreedTerm.days
      : kind === "custom" && offer
        ? Math.max(1, Number(offer.term_days || (offer.billing_period === "annual" ? 365 : 30)))
        : kind === "credits"
          ? 0
          : 30;
    const termStart = agreedTerm?.startsAt || new Date();
    const termEnd = agreedTerm
      ? agreedTerm.endsAt
      : termDays
        ? new Date(termStart.getTime() + termDays * 24 * 60 * 60 * 1000)
        : null;
    const creditsToGrant =
      kind === "credits"
        ? Number(payment.credit_amount || 0)
        : kind === "custom" && offer
          ? Math.max(0, Number(offer.credits || 0))
          : 0;

    res.json({
      paymentId: payment.id,
      reference: payment.reference || null,
      status: payment.status,
      alreadyPaid: payment.status === "paid",
      entitlementsApplied:
        payment.status === "paid"
          ? !(await paymentEntitlementMissing(payment).catch(() => false))
          : null,
      account: user
        ? { userId: user.id, name: user.full_name, email: user.email, businessName: user.business_name }
        : { userId: payment.user_id, name: "", email: "", businessName: "" },
      action:
        kind === "credits"
          ? "Add purchased credits"
          : kind === "upgrade"
            ? "Apply the plan upgrade"
            : kind === "custom"
              ? "Activate the custom agreement"
              : "Activate the standard plan",
      planId: payment.target_plan_id || payment.plan_id,
      planName: offer?.name || plan?.name || payment.plan_id,
      agreement: offer
        ? {
            id: offer.id,
            name: offer.name,
            billingPeriod: offer.billing_period,
            termDays,
            startsOn: offer.starts_on || null,
            assistants: offer.assistant_limit ?? offer.website_limit ?? null,
            staff: offer.staff_allowance ?? null,
            features: String(offer.included_features || "")
              .split(/[,\n]/)
              .map((line) => line.trim())
              .filter(Boolean),
          }
        : null,
      amount: Number(payment.amount || 0),
      currency: payment.currency || "USD",
      localAmount: payment.local_amount == null ? null : Number(payment.local_amount),
      paymentCurrency: payment.payment_currency || payment.currency || "USD",
      term: termDays
        ? { days: termDays, startsAt: termStart.toISOString(), endsAt: termEnd.toISOString() }
        : null,
      creditsToGrant,
      standardPlanAllowance:
        kind === "plan" || kind === "upgrade" ? Number(plan?.credit_limit || 0) : 0,
      currentState: {
        planId: sub?.plan_id || null,
        status: sub?.status || null,
        currentPeriodEnd: sub?.current_period_end || null,
        liveAgreements: liveAgreements.map((item) => ({
          name: item.name,
          billingPeriod: item.billing_period,
          endsAt: item.ends_at,
        })),
        note:
          (kind === "custom" || kind === "upgrade") && liveAgreements.length
            ? "This agreement will run beside the existing plan and agreements. Each keeps its own end date."
            : "",
      },
    });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "That payment reference is not valid." });
    }
    next(error);
  }
});

router.post("/payments/:id/verify", async (req, res, next) => {
  try {
    /* A bad id must be a clear 400, not a database cast error surfacing as a
       generic 500 "Something went wrong". */
    const { id } = z.object({ id: z.string().uuid("That payment reference is not valid.") }).parse(req.params);
    const payment = await one("select * from payments where id = $1", [id]);
    if (!payment) return res.status(404).json({ error: "Payment not found." });
    if (payment.status === "rejected") {
      return res.status(400).json({ error: "This payment was rejected. Ask the customer to choose the plan again." });
    }
    /* A payment that is already marked paid may never have reached the
       customer's account: the plan was not changed and the credits were not
       granted. Verifying it again re-applies what was paid for, instead of
       refusing with "already paid" while the customer stays on the old plan. */
    if (payment.status === "paid") {
      const repair = await repairPaidPayment(payment, {
        verifiedBy: req.user.id,
        method: payment.method || "transfer",
      });
      if (repair.applied) {
        await logAudit({
          actorId: req.user.id,
          action: "payment.repair",
          target: payment.id,
          meta: { reference: payment.reference, amount: Number(payment.amount), currency: payment.currency },
        });
      }
      return res.json({
        ok: true,
        repaired: repair.applied,
        message: repair.applied
          ? "This payment had not been applied to the customer's account. The plan and its credits are active now."
          : "This payment is already verified and the customer's plan and credits are up to date.",
      });
    }

    if (payment.status !== "pending") {
      return res.status(409).json({ error: `This payment is already ${payment.status}. Nothing was activated again.` });
    }

    try {
      await activatePayment(payment, { verifiedBy: req.user.id, method: payment.method || "transfer" });
    } catch (error) {
      /* Activation writes the invoice last. If the write succeeded and a later
         side effect failed, the money is confirmed: report success instead of
         telling the operator it went wrong while the customer sees it paid. */
      const after = await one("select status from payments where id = $1", [id]);
      if (after?.status !== "paid") {
        console.error(`[admin] payment ${payment.reference || id} activation failed: ${error.message}`);
        return res.status(400).json({
          error: error.message || "This payment could not be activated.",
          code: "ACTIVATION_FAILED",
        });
      }
      console.error(`[admin] payment ${payment.reference || id} activated, later step failed: ${error.message}`);
    }

    await logAudit({
      actorId: req.user.id,
      action: "payment.verify",
      target: id,
      meta: { reference: payment.reference, amount: Number(payment.amount), currency: payment.currency },
    });
    const confirmed = await one("select status from payments where id = $1", [id]);
    if (confirmed?.status !== "paid") {
      return res.status(409).json({
        error: "The payment was not marked paid, so nothing was activated. Check the invoice and try again.",
        code: "NOT_ACTIVATED",
      });
    }
    const isCustom = (payment.kind || "plan") === "custom";
    res.json({
      ok: true,
      paymentId: id,
      message: isCustom
        ? "Payment verified. The custom offer is active and its allowances are applied."
        : "Payment verified. The customer is now on the plan.",
    });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "That payment reference is not valid." });
    }
    next(error);
  }
});

router.post("/payments/:id/reject", async (req, res, next) => {
  try {
    const { reason } = z
      .object({ reason: z.string().trim().max(300).optional().default("") })
      .parse(req.body || {});

    const updated = await one(
      `update payments set status = 'rejected', rejected_reason = $2 where id = $1 returning *`,
      [req.params.id, reason || "Not received"]
    );
    if (!updated) return res.status(404).json({ error: "Payment not found." });

    await logAudit({
      actorId: req.user.id,
      action: "payment.reject",
      target: updated.id,
      meta: { reference: updated.reference, reason: reason || "Not received" },
    });
    res.json({ ok: true, message: "Payment rejected. The plan was not activated." });
  } catch (error) {
    next(error);
  }
});

/* Every business and assistant on the platform, for operator monitoring. */
router.get("/businesses", async (req, res, next) => {
  try {
    const q = searchTerm(req.query.q);
    const rows = await query(
      `select u.id as user_id, u.full_name, u.email, u.suspended_at, u.created_at,
              b.name, b.industry, b.website, b.phone,
              (select count(*)::int from assistants a where a.user_id = u.id) as assistants,
              (select count(*)::int from conversations c where c.user_id = u.id) as conversations,
              (select count(*)::int from leads l where l.user_id = u.id) as leads
         from users u
         left join businesses b on b.user_id = u.id
        where u.role = 'client'
          and ($1 = '%%' or u.full_name ilike $1 or u.email ilike $1 or b.name ilike $1)
        order by u.created_at desc
        limit 100`,
      [q]
    );

    res.json({
      businesses: rows.map((row) => ({
        userId: row.user_id,
        owner: row.full_name,
        email: row.email,
        name: row.name || "",
        industry: row.industry || "",
        website: row.website || "",
        phone: row.phone || "",
        suspended: Boolean(row.suspended_at),
        assistants: row.assistants,
        conversations: row.conversations,
        leads: row.leads,
        createdAt: row.created_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/assistants", async (req, res, next) => {
  try {
    const q = searchTerm(req.query.q);
    const rows = await query(
      `select a.id, a.name, a.is_active, a.created_at, a.user_id,
              u.full_name, u.email,
              (select count(*)::int from conversations c where c.assistant_id = a.id) as conversations,
              (select count(*)::int from messages m join conversations c on c.id = m.conversation_id
                where c.assistant_id = a.id) as messages
         from assistants a
         join users u on u.id = a.user_id
        where $1 = '%%' or a.name ilike $1 or u.email ilike $1 or u.full_name ilike $1
        order by a.created_at desc
        limit 100`,
      [q]
    );

    res.json({
      assistants: rows.map((row) => ({
        id: row.id,
        name: row.name,
        active: Boolean(row.is_active),
        owner: row.full_name,
        email: row.email,
        conversations: row.conversations,
        messages: row.messages,
        createdAt: row.created_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

/* Activity and usage across the platform. */
router.get("/platform", async (req, res, next) => {
  try {
    const activity = await one(
      `select
         (select count(*)::int from messages where created_at > now() - interval '7 days') as messages_week,
         (select count(*)::int from conversations where created_at > now() - interval '7 days') as conversations_week,
         (select count(*)::int from leads where created_at > now() - interval '7 days') as leads_week,
         (select count(*)::int from leads) as leads,
         (select count(*)::int from assistants where is_active) as active_assistants,
         (select count(*)::int from users where suspended_at is not null) as suspended_users`
    );

    const daily = await query(
      `select to_char(day, 'YYYY-MM-DD') as day,
              (select count(*)::int from messages m
                where m.created_at >= day and m.created_at < day + interval '1 day') as messages,
              (select count(*)::int from leads l
                where l.created_at >= day and l.created_at < day + interval '1 day') as leads
         from generate_series(date_trunc('day', now()) - interval '6 days', date_trunc('day', now()), interval '1 day') as day
        order by day asc`
    );

    const busiest = await query(
      `select u.id, u.full_name, u.email,
              (select count(*)::int from messages m join conversations c on c.id = m.conversation_id
                where c.user_id = u.id) as messages
         from users u
        where u.role = 'client'
        order by messages desc, u.created_at desc
        limit 5`
    );

    res.json({
      activity: {
        messagesThisWeek: activity.messages_week,
        conversationsThisWeek: activity.conversations_week,
        leadsThisWeek: activity.leads_week,
        leads: activity.leads,
        activeAssistants: activity.active_assistants,
        suspendedUsers: activity.suspended_users,
      },
      daily: daily.map((row) => ({ day: row.day, messages: row.messages, leads: row.leads })),
      busiest: busiest.map((row) => ({ id: row.id, name: row.full_name, email: row.email, messages: row.messages })),
    });
  } catch (error) {
    next(error);
  }
});

/* Is the configured sender actually accepted by the provider? */
router.get("/email", async (req, res, next) => {
  try {
    res.json(await mailDiagnostics());
  } catch (error) {
    next(error);
  }
});

router.post("/email-test", async (req, res, next) => {
  try {
    const result = await sendTestEmail(req.user.email);
    res.json({
      delivered: result.delivered,
      provider: result.provider || "",
      failures: result.failures || [],
      message: result.delivered
        ? `Test email sent to ${req.user.email} through ${result.provider}.`
        : "The email provider rejected the test message — see the provider response below.",
    });
  } catch (error) {
    next(error);
  }
});

router.get("/conversations", async (req, res, next) => {
  try {
    const q = searchTerm(req.query.q);
    const rows = await query(
      `select c.id, c.title, c.updated_at,
              a.name as assistant_name,
              u.full_name, u.email,
              (select count(*)::int from messages m where m.conversation_id = c.id) as message_count
         from conversations c
         join assistants a on a.id = c.assistant_id
         join users u on u.id = c.user_id
        where $1 = '%%'
           or c.title ilike $1
           or u.email ilike $1
           or u.full_name ilike $1
           or a.name ilike $1
        order by c.updated_at desc
        limit 50`,
      [q]
    );

    res.json({
      conversations: rows.map((row) => ({
        id: row.id,
        title: row.title,
        assistantName: row.assistant_name,
        userName: row.full_name,
        userEmail: row.email,
        messageCount: row.message_count,
        updatedAt: row.updated_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

/* ---------- marketing and acquisition ---------- */

/* Acquisition funnel built only from stored records: website enquiries, chat
   leads, accounts and conversations. Nothing is projected or inferred except
   the email-match between an enquiry and an existing account, which is
   reported as a count of exact address matches. */
router.get("/marketing", async (req, res, next) => {
  try {
    const { days, from, to } = rangeFrom(req.query);
    const [enquiries, enquiryTotals, enquiriesByService, matchedAccounts, leads, leadTotals, leadsByStatus, leadsBySource, accounts, conversations] =
      await Promise.all([
        one(
          `select count(*)::int as total,
                  count(*) filter (where status in ('Quoted', 'Approved', 'Completed'))::int as quoted,
                  count(*) filter (where status in ('Approved', 'Completed'))::int as approved,
                  count(*) filter (where payment_status = 'Paid')::int as paid
             from project_enquiries
            where created_at >= $1 and created_at < $2`,
          [from, to]
        ),
        one("select count(*)::int as total from project_enquiries"),
        query(
          `select service, count(*)::int as count
             from project_enquiries
            where created_at >= $1 and created_at < $2
            group by service order by count desc limit 10`,
          [from, to]
        ),
        one(
          `select count(*)::int as matched
             from project_enquiries e
            where e.created_at >= $1 and e.created_at < $2
              and exists (select 1 from users u
                           where lower(u.email) = lower(e.email) and u.role <> 'admin')`,
          [from, to]
        ),
        one(
          `select count(*)::int as total,
                  count(*) filter (where email <> '' or phone <> '')::int as contactable,
                  count(*) filter (where status = 'converted')::int as converted
             from leads
            where created_at >= $1 and created_at < $2`,
          [from, to]
        ),
        one("select count(*)::int as total, count(*) filter (where status = 'converted')::int as converted from leads"),
        query(
          `select status, count(*)::int as count from leads
            where created_at >= $1 and created_at < $2 group by status order by count desc`,
          [from, to]
        ),
        query(
          `select source, count(*)::int as count from leads
            where created_at >= $1 and created_at < $2 group by source order by count desc`,
          [from, to]
        ),
        one(
          `select count(*)::int as in_range,
                  (select count(*)::int from users where role <> 'admin') as total
             from users where role <> 'admin' and created_at >= $1 and created_at < $2`,
          [from, to]
        ),
        one(
          `select count(*)::int as total,
                  count(*) filter (where channel = 'widget')::int as website
             from conversations where created_at >= $1 and created_at < $2`,
          [from, to]
        ),
      ]);

    const enquiryCount = Number(enquiries?.total || 0);
    const leadCount = Number(leads?.total || 0);
    const rate = (value, base) => (Number(base) > 0 ? Math.round((Number(value) / Number(base)) * 1000) / 10 : 0);

    res.json({
      days,
      range: { from: from.toISOString(), to: to.toISOString() },
      enquiries: {
        inRange: enquiryCount,
        total: Number(enquiryTotals?.total || 0),
        quoted: Number(enquiries?.quoted || 0),
        approved: Number(enquiries?.approved || 0),
        paid: Number(enquiries?.paid || 0),
        matchedAccounts: Number(matchedAccounts?.matched || 0),
        quoteRate: rate(enquiries?.quoted, enquiryCount),
        winRate: rate(enquiries?.paid, enquiryCount),
        byService: enquiriesByService.map((row) => ({ service: row.service, count: Number(row.count || 0) })),
      },
      leads: {
        inRange: leadCount,
        total: Number(leadTotals?.total || 0),
        contactable: Number(leads?.contactable || 0),
        converted: Number(leads?.converted || 0),
        convertedAllTime: Number(leadTotals?.converted || 0),
        contactRate: rate(leads?.contactable, leadCount),
        conversionRate: rate(leads?.converted, leadCount),
        byStatus: leadsByStatus.map((row) => ({ status: row.status, count: Number(row.count || 0) })),
        bySource: leadsBySource.map((row) => ({ source: row.source, count: Number(row.count || 0) })),
      },
      accounts: {
        inRange: Number(accounts?.in_range || 0),
        total: Number(accounts?.total || 0),
      },
      conversations: {
        inRange: Number(conversations?.total || 0),
        website: Number(conversations?.website || 0),
      },
    });
  } catch (error) {
    next(error);
  }
});

/* ---------- project enquiries and quotations ---------- */

const PROJECT_STATUSES = ["New", "Reviewing", "Quoted", "Approved", "Rejected", "Completed"];
const PROJECT_PAYMENT_STATUSES = ["Unpaid", "Deposit paid", "Part paid", "Paid", "Refunded"];

const projectApi = (row) => {
  const service = findService(row.service);
  /* Starting prices are USD; older enquiries may still carry a converted
     amount, so the stored value wins and the catalogue is the fallback. */
  const fallbackPrice = service ? startingPrice(service) : 0;
  return {
    id: row.id,
    reference: `SBD-${String(row.id).slice(0, 8).toUpperCase()}`,
    fullName: row.full_name,
    businessName: row.business_name || "",
    email: row.email,
    phone: row.phone,
    service: row.service,
    serviceName: service?.name || row.service,
    currency: row.currency,
    startingPrice: {
      amount: Number(row.starting_price_amount ?? fallbackPrice) || 0,
      currency: row.starting_price_currency || row.currency,
    },
    estimatedBudget: row.estimated_budget || "",
    description: row.description,
    additionalRequirements: row.additional_requirements || "",
    status: row.status,
    quotationAmount: row.quotation_amount === null ? null : Number(row.quotation_amount),
    quotationCurrency: row.quotation_currency || row.currency,
    includedServices: row.included_services || "",
    costLines: Array.isArray(row.cost_lines) ? row.cost_lines : [],
    paymentArrangement: row.payment_arrangement || "",
    paymentStatus: row.payment_status || "Unpaid",
    paymentReference: row.payment_reference || "",
    history: Array.isArray(row.history) ? row.history : [],
    notificationStatus: row.notification_status || "pending",
    notificationError: row.notification_error || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

router.get("/projects", async (req, res, next) => {
  try {
    const status = PROJECT_STATUSES.includes(String(req.query.status)) ? req.query.status : "";
    const q = searchTerm(req.query.q);
    const rows = await query(
      `select * from project_enquiries
        where ($1 = '' or status = $1)
          and ($2 = '%%'
               or full_name ilike $2
               or business_name ilike $2
               or email ilike $2
               or phone ilike $2
               or service ilike $2)
        order by created_at desc
        limit 200`,
      [status, q]
    );
    res.json({ enquiries: rows.map(projectApi), total: rows.length });
  } catch (error) {
    next(error);
  }
});

router.get("/projects/:id", async (req, res, next) => {
  try {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const row = await one("select * from project_enquiries where id = $1", [id]);
    if (!row) return res.status(404).json({ error: "That project enquiry was not found." });
    res.json({ project: projectApi(row) });
  } catch (error) {
    next(error);
  }
});

const projectPatch = z.object({
  status: z.enum(PROJECT_STATUSES).optional(),
  quotationAmount: z.union([z.number().nonnegative(), z.null()]).optional(),
  quotationCurrency: z.enum(["NGN", "USD"]).nullable().optional(),
  includedServices: z.string().trim().max(4000).optional(),
  costLines: z
    .array(
      z.object({
        label: z.string().trim().min(1, "Give every additional cost a label.").max(160),
        amount: z.number().nonnegative("Costs cannot be negative."),
      })
    )
    .max(20)
    .optional(),
  paymentArrangement: z.string().trim().max(1000).optional(),
  paymentStatus: z.enum(PROJECT_PAYMENT_STATUSES).optional(),
  paymentReference: z.string().trim().max(160).optional(),
  note: z.string().trim().max(1000).optional().default(""),
});

router.patch("/projects/:id", async (req, res, next) => {
  try {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = projectPatch.parse(req.body);
    const existing = await one("select * from project_enquiries where id = $1", [id]);
    if (!existing) return res.status(404).json({ error: "That project enquiry was not found." });

    const changes = [];
    if (body.status && body.status !== existing.status) {
      changes.push(`Status changed from ${existing.status} to ${body.status}`);
    }
    if (body.quotationAmount !== undefined) {
      changes.push(
        body.quotationAmount === null
          ? "Quotation cleared"
          : `Quotation set to ${body.quotationCurrency || existing.quotation_currency || existing.currency} ${body.quotationAmount.toFixed(2)}`
      );
    }
    if (body.costLines !== undefined && JSON.stringify(body.costLines) !== JSON.stringify(existing.cost_lines || [])) {
      changes.push("Additional costs updated");
    }
    if (body.includedServices !== undefined && body.includedServices !== (existing.included_services || "")) {
      changes.push("Included services updated");
    }
    if (body.paymentArrangement !== undefined && body.paymentArrangement !== (existing.payment_arrangement || "")) {
      changes.push("Payment arrangement updated");
    }
    if (body.paymentStatus && body.paymentStatus !== existing.payment_status) {
      changes.push(`Payment status changed from ${existing.payment_status} to ${body.paymentStatus}`);
    }
    if (body.paymentReference !== undefined && body.paymentReference !== (existing.payment_reference || "")) {
      changes.push("Payment reference updated");
    }

    const history = Array.isArray(existing.history) ? [...existing.history] : [];
    const note = changes.join(". ");
    if (note || body.note) {
      history.push({
        at: new Date().toISOString(),
        by: req.user.email,
        note: [note, body.note].filter(Boolean).join(". "),
      });
    }

    const row = await one(
      `update project_enquiries
          set status = coalesce($2, status),
              quotation_amount = $3,
              quotation_currency = $4,
              included_services = coalesce($5, included_services),
              cost_lines = $6,
              payment_arrangement = coalesce($7, payment_arrangement),
              payment_status = coalesce($8, payment_status),
              payment_reference = coalesce($9, payment_reference),
              history = $10::jsonb,
              updated_at = now()
        where id = $1
        returning *`,
      [
        id,
        body.status ?? null,
        body.quotationAmount === undefined ? existing.quotation_amount : body.quotationAmount,
        body.quotationAmount === undefined
          ? existing.quotation_currency
          : body.quotationCurrency ?? existing.quotation_currency ?? existing.currency,
        body.includedServices ?? null,
        JSON.stringify(body.costLines === undefined ? existing.cost_lines || [] : body.costLines),
        body.paymentArrangement ?? null,
        body.paymentStatus ?? null,
        body.paymentReference ?? null,
        JSON.stringify(history),
      ]
    );

    res.json({ project: projectApi(row), message: "Project enquiry updated." });
  } catch (error) {
    next(error);
  }
});

/* AI usage and spend, operator-only. Customers must never see these internal
   dollar figures: they only ever see their SBD AI credit allowance. */
router.get("/usage", async (req, res, next) => {
  try {
    const month = await one(
      `select
         coalesce(sum(case when created_at >= date_trunc('month', now()) then cost_usd else 0 end), 0) as month_cost,
         coalesce(sum(case when created_at >= date_trunc('month', now()) then credits else 0 end), 0) as month_credits,
         count(case when created_at >= date_trunc('month', now()) then 1 end)::int as month_requests,
         coalesce(sum(case when created_at >= date_trunc('month', now()) then prompt_tokens else 0 end), 0) as month_prompt_tokens,
         coalesce(sum(case when created_at >= date_trunc('month', now()) then cached_tokens else 0 end), 0) as month_cached_tokens,
         coalesce(sum(case when created_at >= date_trunc('month', now()) then completion_tokens else 0 end), 0) as month_completion_tokens,
         coalesce(sum(cost_usd), 0) as all_cost,
         coalesce(sum(credits), 0) as all_credits,
         count(*)::int as all_requests
       from ai_usage_events`
    );

    const customers = await query(
      `select u.id as user_id, u.full_name, u.email, u.suspended_at,
              s.plan_id, coalesce(p.name, s.plan_id) as plan_name,
              p.credit_limit, p.underlying_cost,
              coalesce(s.credits_used, 0) as credits_used,
              coalesce(s.spending_used, 0) as spending_used,
              coalesce(e.requests, 0) as requests,
              coalesce(e.prompt_tokens, 0) as prompt_tokens,
              coalesce(e.cached_tokens, 0) as cached_tokens,
              coalesce(e.completion_tokens, 0) as completion_tokens,
              coalesce(e.cost_usd, 0) as cost_usd
         from users u
         left join subscriptions s on s.user_id = u.id
         left join plans p on p.id = s.plan_id
         left join (
           select user_id,
                  count(*) as requests,
                  sum(prompt_tokens) as prompt_tokens,
                  sum(cached_tokens) as cached_tokens,
                  sum(completion_tokens) as completion_tokens,
                  sum(cost_usd) as cost_usd
             from ai_usage_events
            where created_at >= date_trunc('month', now())
            group by user_id
         ) e on e.user_id = u.id
        where u.role = 'client'
        order by coalesce(e.cost_usd, 0) desc, u.created_at desc
        limit 200`
    );

    const plans = await query(
      `select s.plan_id, coalesce(p.name, s.plan_id) as plan_name,
              count(*)::int as customers,
              coalesce(sum(s.credits_used), 0) as credits_used,
              coalesce(sum(s.spending_used), 0) as spending_used
         from subscriptions s
         left join plans p on p.id = s.plan_id
        group by s.plan_id, p.name
        order by s.plan_id`
    );

    res.json({
      monthLabel: new Date().toISOString().slice(0, 7),
      totals: {
        costUsd: Number(month?.month_cost || 0),
        credits: Number(month?.month_credits || 0),
        requests: Number(month?.month_requests || 0),
        promptTokens: Number(month?.month_prompt_tokens || 0),
        cachedTokens: Number(month?.month_cached_tokens || 0),
        completionTokens: Number(month?.month_completion_tokens || 0),
        allTimeCostUsd: Number(month?.all_cost || 0),
        allTimeCredits: Number(month?.all_credits || 0),
        allTimeRequests: Number(month?.all_requests || 0),
      },
      customers: customers.map((row) => {
        const creditsUsed = Number(row.credits_used || 0);
        const creditLimit = row.credit_limit == null ? null : Number(row.credit_limit);
        const spendingUsed = Number(row.spending_used || 0);
        const spendingCap = row.underlying_cost == null ? null : Number(row.underlying_cost);
        /* Negative credits_used is unused credit carried forward by an upgrade,
           never a debt, so the percentage starts at zero. */
        const creditPercent = creditLimit ? Math.max(0, Math.min(100, Math.round((creditsUsed / creditLimit) * 100))) : null;
        const spendPercent = spendingCap ? Math.min(100, Math.round((spendingUsed / spendingCap) * 100)) : null;
        const atLimit = (creditLimit != null && creditsUsed >= creditLimit) ||
          (spendingCap != null && spendingUsed >= spendingCap);
        const approaching = !atLimit && ((creditPercent ?? 0) >= 80 || (spendPercent ?? 0) >= 80);
        return {
          userId: row.user_id,
          name: row.full_name,
          email: row.email,
          planId: row.plan_id,
          planName: row.plan_name || "No plan",
          creditsUsed,
          creditLimit,
          creditPercent,
          spendingUsed,
          spendingCap,
          spendPercent,
          requests: Number(row.requests || 0),
          promptTokens: Number(row.prompt_tokens || 0),
          cachedTokens: Number(row.cached_tokens || 0),
          completionTokens: Number(row.completion_tokens || 0),
          costUsd: Number(row.cost_usd || 0),
          atLimit,
          approaching,
        };
      }),
      plans: plans.map((row) => ({
        planId: row.plan_id,
        planName: row.plan_name || row.plan_id,
        customers: Number(row.customers || 0),
        creditsUsed: Number(row.credits_used || 0),
        spendingUsed: Number(row.spending_used || 0),
      })),
    });
  } catch (error) {
    next(error);
  }
});

/* ---------- additional-credit packages ---------- */
/* The operator is the only source of package prices and credit amounts. Until
   a package is created and active, the customer's purchase button stays
   disabled. */

const packageSchema = z.object({
  name: z.string().trim().min(2, "Give the pack a name.").max(80),
  credits: z.coerce.number().int().min(1, "Credits must be at least 1.").max(10_000_000),
  price: z.coerce.number().min(0.01, "The price must be greater than zero.").max(1_000_000),
  currency: z.string().trim().length(3).optional().default("USD"),
  active: z.boolean().optional().default(true),
  sortOrder: z.coerce.number().int().min(0).max(999).optional().default(0),
});

router.get("/credit-packages", async (req, res, next) => {
  try {
    const rows = await query(
      `select * from credit_packages order by sort_order asc, credits asc`
    );
    const sold = await one(
      `select count(*)::int as purchases, coalesce(sum(credits), 0)::int as credits
         from credit_purchases`
    );
    res.json({
      packages: rows.map((row) => ({
        id: row.id,
        name: row.name,
        credits: Number(row.credits),
        price: Number(row.price),
        currency: row.currency,
        active: Boolean(row.active),
        sortOrder: row.sort_order,
        createdAt: row.created_at,
      })),
      sold: { purchases: Number(sold?.purchases || 0), credits: Number(sold?.credits || 0) },
    });
  } catch (error) {
    next(error);
  }
});

router.post("/credit-packages", async (req, res, next) => {
  try {
    const body = packageSchema.parse(req.body || {});
    const row = await one(
      `insert into credit_packages (name, credits, price, currency, active, sort_order)
       values ($1, $2, $3, $4, $5, $6) returning *`,
      [body.name, body.credits, body.price, body.currency.toUpperCase(), body.active, body.sortOrder]
    );
    res.status(201).json({
      package: {
        id: row.id,
        name: row.name,
        credits: Number(row.credits),
        price: Number(row.price),
        currency: row.currency,
        active: Boolean(row.active),
      },
      message: `${row.credits.toLocaleString("en-GB")} credit pack created. It is now purchasable.`,
    });
  } catch (error) {
    next(error);
  }
});

router.patch("/credit-packages/:id", async (req, res, next) => {
  try {
    const body = packageSchema.partial().parse(req.body || {});
    const existing = await one("select * from credit_packages where id = $1", [req.params.id]);
    if (!existing) return res.status(404).json({ error: "Credit pack not found." });
    const row = await one(
      `update credit_packages
          set name = coalesce($2, name),
              credits = coalesce($3, credits),
              price = coalesce($4, price),
              currency = coalesce($5, currency),
              active = coalesce($6, active),
              sort_order = coalesce($7, sort_order),
              updated_at = now()
        where id = $1
        returning *`,
      [
        req.params.id,
        body.name ?? null,
        body.credits ?? null,
        body.price ?? null,
        body.currency ? body.currency.toUpperCase() : null,
        body.active ?? null,
        body.sortOrder ?? null,
      ]
    );
    res.json({
      package: {
        id: row.id,
        name: row.name,
        credits: Number(row.credits),
        price: Number(row.price),
        currency: row.currency,
        active: Boolean(row.active),
      },
      message: "Credit pack updated.",
    });
  } catch (error) {
    next(error);
  }
});

router.delete("/credit-packages/:id", async (req, res, next) => {
  try {
    const row = await one("delete from credit_packages where id = $1 returning id", [
      req.params.id,
    ]);
    if (!row) return res.status(404).json({ error: "Credit pack not found." });
    res.json({ ok: true, message: "Credit pack removed. Existing purchases are not affected." });
  } catch (error) {
    next(error);
  }
});

/* ---- Support tickets ---------------------------------------------------- */
router.get("/support", async (req, res, next) => {
  try {
    const status = String(req.query.status || "").trim();
    const q = String(req.query.q || "").trim();
    const rows = await query(
      `select t.*, u.full_name, u.email, u.business_name,
              (select count(*)::int from support_messages m where m.ticket_id = t.id) as message_count,
              (select body from support_messages m where m.ticket_id = t.id order by m.created_at desc limit 1) as last_message
         from support_tickets t
         join users u on u.id = t.user_id
        where ($1 = '' or t.status = $1)
          and ($2 = '' or t.subject ilike '%' || $2 || '%' or u.email ilike '%' || $2 || '%' or u.full_name ilike '%' || $2 || '%')
        order by t.updated_at desc
        limit 200`,
      [status, q]
    );
    res.json({
      tickets: rows.map((row) => ({
        id: row.id,
        subject: row.subject,
        category: row.category,
        priority: row.priority,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        messageCount: Number(row.message_count || 0),
        lastMessage: row.last_message || "",
        customer: { name: row.full_name, email: row.email, businessName: row.business_name },
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/support/:id", async (req, res, next) => {
  try {
    const ticket = await one(
      `select t.*, u.full_name, u.email, u.business_name, u.id as user_id
         from support_tickets t join users u on u.id = t.user_id
        where t.id = $1`,
      [req.params.id]
    );
    if (!ticket) return res.status(404).json({ error: "Ticket not found." });
    const messages = await query(
      `select id, author_role, body, created_at from support_messages where ticket_id = $1 order by created_at asc`,
      [ticket.id]
    );
    res.json({
      ticket: {
        id: ticket.id,
        subject: ticket.subject,
        category: ticket.category,
        priority: ticket.priority,
        status: ticket.status,
        createdAt: ticket.created_at,
        customer: {
          id: ticket.user_id,
          name: ticket.full_name,
          email: ticket.email,
          businessName: ticket.business_name,
        },
      },
      messages: messages.map((row) => ({ id: row.id, author: row.author_role, body: row.body, createdAt: row.created_at })),
    });
  } catch (error) {
    next(error);
  }
});

router.post("/support/:id/messages", async (req, res, next) => {
  try {
    const body = String(req.body?.message || "").trim();
    if (!body) return res.status(400).json({ error: "Write a reply first." });
    const ticket = await one("select * from support_tickets where id = $1", [req.params.id]);
    if (!ticket) return res.status(404).json({ error: "Ticket not found." });
    await query(
      `insert into support_messages (ticket_id, author_role, author_id, body) values ($1, 'staff', $2, $3)`,
      [ticket.id, req.user.id, body]
    );
    await query(
      `update support_tickets set status = 'pending', updated_at = now(), last_staff_reply_at = now() where id = $1`,
      [ticket.id]
    );
    await createNotification({
      userId: ticket.user_id,
      kind: "support_reply",
      title: "Support replied to your ticket",
      body: `We replied to "${ticket.subject}". Open Support in your dashboard to read it.`,
      link: "/dashboard?tab=support",
      dedupeKey: `support:${ticket.id}:${Date.now()}`,
      emailSubject: "Support replied to your ticket",
      emailText: `We replied to "${ticket.subject}". Open Support in your dashboard to read it.`,
    }).catch(() => {});
    await logAudit({ actorId: req.user.id, action: "support.reply", target: ticket.id, meta: { subject: ticket.subject } });
    res.status(201).json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.patch("/support/:id", async (req, res, next) => {
  try {
    const status = String(req.body?.status || "").trim();
    const priority = String(req.body?.priority || "").trim();
    if (status && !["open", "pending", "resolved"].includes(status)) {
      return res.status(400).json({ error: "Unknown ticket status." });
    }
    if (priority && !["low", "normal", "high", "urgent"].includes(priority)) {
      return res.status(400).json({ error: "Unknown priority." });
    }
    const ticket = await one(
      `update support_tickets
          set status = coalesce(nullif($2, ''), status),
              priority = coalesce(nullif($3, ''), priority),
              updated_at = now()
        where id = $1 returning *`,
      [req.params.id, status, priority]
    );
    if (!ticket) return res.status(404).json({ error: "Ticket not found." });
    await logAudit({ actorId: req.user.id, action: "support.update", target: ticket.id, meta: { status: ticket.status, priority: ticket.priority } });
    res.json({ ticket: { id: ticket.id, status: ticket.status, priority: ticket.priority } });
  } catch (error) {
    next(error);
  }
});


/* ---- Subscription management ------------------------------------------- */
/* Credit transaction audit trail for a customer. Shows monthly allocations,
   expirations, purchased credit additions, and usage deductions. */
router.get("/credit-transactions/:userId", async (req, res, next) => {
  try {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);

    const user = await one("select full_name, email from users where id = $1", [userId]);
    if (!user) return res.status(404).json({ error: "Customer not found." });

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
      [userId]
    );

    res.json({
      customer: { name: user.full_name, email: user.email },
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
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the details." });
    }
    next(error);
  }
});

router.get("/subscriptions", async (req, res, next) => {
  try {
    const status = String(req.query.status || "").trim();
    const q = String(req.query.q || "").trim();
    const rows = await query(
      `select s.*, u.full_name, u.email, u.business_name, p.name as plan_name, p.price, p.currency,
              p.credit_limit, p.message_limit, p.staff_limit,
              coalesce(p.custom, false) as custom_plan, coalesce(p.one_off_carrier, false) as one_off_carrier,
              (select count(*)::int from staff_members sm
                where sm.owner_id = s.user_id and sm.status in ('invited', 'active')) as staff_used,
              /* A verified, unrefunded plan payment is the only thing that may
                 make an administrator's "Active" selection paid rather than a
                 complimentary activation. */
              (select count(*)::int from payments pay
                where pay.user_id = s.user_id and pay.status = 'paid'
                  and pay.kind <> 'credits') as verified_payments,
              (select max(pay.verified_at) from payments pay
                where pay.user_id = s.user_id and pay.status = 'paid'
                  and pay.kind <> 'credits') as last_verified_payment_at,
              /* A custom plan is listed with the agreement behind it: its own
                 name, term end and grant state, so an ended agreement can
                 never look active next to a later subscription due time. */
              co.id as offer_id, co.name as offer_name, co.billing_period as offer_billing_period,
              co.term_days as offer_term_days, co.activated_at as offer_activated_at,
              co.term_ends_at as offer_term_ends_at, co.ended_at as offer_ended_at,
              co.credits as offer_credits,
              co.granted_credits_expired_at as offer_credits_expired_at,
              co.granted_credits_expired_amount as offer_credits_expired_amount,
              co.ends_at as offer_ends_at,
              /* The due time the account is judged by: the agreement's own term
                 for a custom plan, the billing period otherwise. */
              case when coalesce(p.custom, false) and co.ends_at is not null
                   then co.ends_at else s.current_period_end end as due_time,
              /* The status the account really has: any plan whose due time has
                 passed is expired, custom agreements included. */
              case when s.status in ('active', 'canceled')
                     and (s.current_period_end is not null and s.current_period_end <= now())
                   then 'expired'
                   else s.status end as effective_status
         from subscriptions s
         join users u on u.id = s.user_id
         left join plans p on p.id = s.plan_id
         left join lateral (
           select o.id, o.name, o.billing_period, o.term_days, o.activated_at,
                  o.term_ends_at, o.ended_at, o.credits,
                  o.granted_credits_expired_at, o.granted_credits_expired_amount,
                  coalesce(o.term_ends_at,
                           coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days') as ends_at
             from custom_offers o
            where o.id = s.custom_offer_id
         ) co on true
        where ($1 = '' or (case when s.status in ('active', 'canceled')
                                  and (s.current_period_end is not null and s.current_period_end <= now())
                                then 'expired'
                                else s.status end) = $1)
          and ($2 = '' or u.email ilike '%' || $2 || '%' or u.full_name ilike '%' || $2 || '%')
        order by s.updated_at desc
        limit 200`,
      [status, q]
    );
    const withAccess = await Promise.all(
      rows.map(async (row) => {
        const entitlement = await subscriptionEntitlement(row.user_id, "website_ai");
        return {
          row,
          aiAccess: entitlement.ok === true,
          accessReason: entitlement.ok === true ? "" : entitlement.code || "SUBSCRIPTION_INACTIVE",
        };
      })
    );
    res.json({
      subscriptions: withAccess.map(({ row, aiAccess, accessReason }) => ({
        userId: row.user_id,
        customer: { name: row.full_name, email: row.email, businessName: row.business_name },
        planId: row.plan_id,
        planName: row.plan_name || row.plan_id,
        price: Number(row.price || 0),
        currency: row.currency || "USD",
        status: row.effective_status || row.status,
        storedStatus: row.status,
        customPlan: Boolean(row.custom_plan),
        oneOffCarrier: Boolean(row.one_off_carrier),
        /* The moment this account is judged by (agreement term for a custom
           plan, billing period end otherwise). */
        dueTime: row.due_time || row.current_period_end,
        customOffer: row.offer_id
          ? {
              id: row.offer_id,
              name: row.offer_name,
              billingPeriod: row.offer_billing_period,
              termDays: row.offer_term_days == null ? null : Number(row.offer_term_days),
              activatedAt: row.offer_activated_at || null,
              termEndsAt: row.offer_term_ends_at || null,
              endedAt: row.offer_ended_at || null,
              computedEnd: row.offer_ends_at || null,
              credits: Number(row.offer_credits || 0),
              creditsExpiredAt: row.offer_credits_expired_at || null,
              creditsExpiredAmount:
                row.offer_credits_expired_amount == null
                  ? null
                  : Number(row.offer_credits_expired_amount),
              /* Live only while its own term still has time and no operator
                 closed it. An agreed end date ends the agreement. */
              live: Boolean(
                row.offer_ended_at == null &&
                  row.offer_ends_at &&
                  new Date(row.offer_ends_at) > new Date()
              ),
            }
          : null,
        startedAt: row.started_at,
        currentPeriodEnd: row.current_period_end,
        cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
        creditsUsed: Number(row.credits_used || 0),
        carriedForwardCredits: Number(row.carried_forward_credits || 0),
        creditLimit: row.credit_limit == null ? null : Number(row.credit_limit),
        agentAllowance: row.agent_allowance ?? null,
        staffAllowance: row.staff_allowance ?? null,
        staffLimit: row.staff_limit == null ? null : Number(row.staff_limit),
        staffUsed: Number(row.staff_used || 0),
        blockedServices: Array.isArray(row.blocked_services) ? row.blocked_services : [],
        verifiedPayments: Number(row.verified_payments || 0),
        lastVerifiedPaymentAt: row.last_verified_payment_at || null,
        aiAccess,
        accessReason,
      })),
      plans: (await query("select id, name, price, currency, custom, staff_limit from plans order by sort_order asc")).map((row) => ({
        id: row.id,
        name: row.name,
        price: Number(row.price),
        currency: row.currency,
        custom: Boolean(row.custom),
        staffLimit: row.staff_limit == null ? null : Number(row.staff_limit),
      })),
    });
  } catch (error) {
    next(error);
  }
});

/* One account's real expiry data, so an operator can see why an account still
   answers as active instead of guessing. Everything that decides access is
   shown as stored, next to the server time it is being judged against:

     - the subscription row's stored label and exact due time;
     - whether that due time is still open, and the state it produces;
     - every custom offer on the account with its own term end, whether that
       term is still live, and what happened to the credits it granted;
     - the seats, staff limit and entitlement the account actually gets now.

   Read-only: it never changes a row. Operator-only, like the rest of the area. */
const OFFER_END_SQL = `coalesce(o.term_ends_at, coalesce(o.activated_at, o.responded_at, o.created_at) + interval '30 days')`;

router.get("/subscriptions/:userId/expiry", async (req, res, next) => {
  try {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const user = await one("select id, full_name, email from users where id = $1", [userId]);
    if (!user) return res.status(404).json({ error: "Customer not found." });

    const now = new Date();
    const sub = await one(
      `select s.*, p.name as plan_name, p.one_off_carrier, p.credit_limit, p.staff_limit,\n              coalesce(p.custom, false) as custom_plan\n         from subscriptions s left join plans p on p.id = s.plan_id\n        where s.user_id = $1`,
      [userId]
    );
    const offers = await query(
      `select o.id, o.name, o.billing_period, o.status, o.term_days, o.expires_at,\n              o.activated_at, o.responded_at, o.created_at, o.ended_at, o.term_ends_at,\n              o.credits, o.credits_granted, o.credits_remaining,\n              o.credits_used_at_grant, o.granted_credits_expired_at,\n              o.granted_credits_expired_amount, o.price, o.currency,\n              (${OFFER_END_SQL}) as computed_end\n         from custom_offers o join custom_requests r on r.id = o.request_id\n        where r.user_id = $1\n        order by o.created_at desc`,
      [userId]
    );

    const entitlement = await subscriptionEntitlement(userId, "website_ai");
    const paidStatus = Boolean(sub && (sub.status === "active" || sub.status === "canceled"));
    const periodOpen = Boolean(sub?.current_period_end && new Date(sub.current_period_end) > now);
    const effectiveStatus = paidStatus && !periodOpen ? "expired" : sub?.status || "none";

    const explain = [];
    if (!sub) {
      explain.push("There is no subscription row for this account, so every paid feature is refused.");
    } else {
      if (paidStatus && periodOpen) {
        explain.push(
          `Stored status is "${sub.status}" and the paid period ends after now, so the account is active.`
        );
      } else if (paidStatus && !periodOpen) {
        explain.push(
          !sub.current_period_end
            ? `Stored status is "${sub.status}" but there is no due time, so the period is treated as closed.`
            : `Stored status is "${sub.status}" but the due time has already passed, so the account is expired (the minute sweep writes that back to the row).`
        );
      } else {
        explain.push(`Stored status is "${sub.status}", which carries no paid access.`);
      }
      if (sub.ai_enabled === false) explain.push("Website AI is switched off on the row (ai_enabled = false).");
      if (sub.one_off_carrier) {
        explain.push(
          "The current plan row is a one-off carrier: its period is the latest paid engagement's term end, and it expires when no engagement has time left."
        );
      }
    }

    const offerViews = offers.map((offer) => {
      const endsAt = offer.computed_end ? new Date(offer.computed_end) : null;
      /* Live is judged on THIS agreement only: it must be paid, activated, not
         closed by an operator, and still inside its own agreed term. A one-off
         grant must also not have been withdrawn yet. The term check applies to
         recurring and one-off agreements alike: an agreed end date ends both. */
      const oneOff = offer.billing_period === "one-off";
      const activated = Boolean(offer.activated_at);
      const grantClosed = offer.granted_credits_expired_at != null;
      const live = Boolean(
        offer.status === "paid" &&
          offer.ended_at == null &&
          activated &&
          endsAt &&
          endsAt.getTime() > now.getTime() &&
          (!oneOff || !grantClosed)
      );
      const declined = ["declined", "rejected", "withdrawn", "cancelled", "canceled"].includes(
        String(offer.status || "").toLowerCase()
      );
      const retained = offer.credits_retained_at != null;
      let grantState;
      if (declined) {
        grantState = grantClosed
          ? `not granted — this offer is ${offer.status}, and the ${Number(
              offer.granted_credits_expired_amount || 0
            ).toLocaleString("en-GB")} credits it wrongly held were withdrawn`
          : "not granted — this offer is " +
            offer.status +
            ", so it grants no credits and no services";
      } else if (offer.status !== "paid" || !offer.activated_at) {
        grantState = `not granted — this offer is ${offer.status} and was never activated, so it grants nothing`;
      } else if (retained) {
        grantState = `kept — the agreement ended early by an operator, so its ${Number(
          offer.credits_retained_amount || 0
        ).toLocaleString("en-GB")} paid-for credits were kept (rule: early end keeps credits); its services stopped`;
      } else if (!offer.granted_credits_expired_at) {
        grantState =
          Number(offer.credits || 0) > 0
            ? "granted — credits are still in the account's balance and have not been expired yet"
            : "no credits granted with this offer";
      } else if (Number(offer.granted_credits_expired_amount || 0) > 0) {
        grantState = `expired — ${Number(offer.granted_credits_expired_amount).toLocaleString("en-GB")} unused granted credits were withdrawn because the agreement reached its agreed end date`;
      } else {
        grantState = "expired — nothing left to withdraw (the grant was fully spent)";
      }
      return {
        id: offer.id,
        name: offer.name,
        price: Number(offer.price || 0),
        currency: offer.currency || "USD",
        billingPeriod: offer.billing_period,
        status: offer.status,
        termDays: offer.term_days == null ? null : Number(offer.term_days),
        activatedAt: offer.activated_at || null,
        termEndsAt: offer.term_ends_at || null,
        computedEnd: offer.computed_end || null,
        endedAt: offer.ended_at || null,
        endedReason: offer.ended_reason || "",
        endedEarly: Boolean(offer.ended_early),
        daysEarly:
          offer.ended_at && endsAt
            ? Math.max(
                0,
                Math.round((endsAt.getTime() - new Date(offer.ended_at).getTime()) / (24 * 60 * 60 * 1000))
              )
            : 0,
        creditsRetained: Number(offer.credits_retained_amount || 0),
        offerValidUntil: offer.expires_at || null,
        credits: Number(offer.credits || 0),
        creditsGranted: offer.credits_granted == null ? null : Number(offer.credits_granted),
        creditsRemaining: offer.credits_remaining == null ? null : Number(offer.credits_remaining),
        creditsUsedAtGrant: offer.credits_used_at_grant == null ? null : Number(offer.credits_used_at_grant),
        grantedCreditsExpiredAt: offer.granted_credits_expired_at || null,
        grantedCreditsExpiredAmount:
          offer.granted_credits_expired_amount == null
            ? null
            : Number(offer.granted_credits_expired_amount),
        live,
        grantState,
      };
    });

    for (const offer of offerViews.filter((item) => item.live)) {
      explain.push(
        `Paid engagement "${offer.name}" still has time on its term (ends ${new Date(offer.computedEnd).toISOString()}), so it keeps — or re-opens — the plan as active.`
      );
    }
    for (const offer of offerViews.filter((item) => item.endedAt)) {
      if (offer.endedReason === "term") {
        explain.push(
          `Agreement "${offer.name}" reached its agreed end ${new Date(offer.computedEnd).toISOString()}. It ended by itself: its services stopped and its unspent grant expired under the stated rule.`
        );
      } else if (offer.endedEarly) {
        explain.push(
          `Agreement "${offer.name}" was ended by an operator on ${new Date(offer.endedAt).toISOString()}, ${offer.daysEarly} day(s) before its agreed term end ${new Date(offer.computedEnd).toISOString()}. The terms ended early: its services stopped early. ${offer.creditsRetained.toLocaleString("en-GB")} granted credits were kept, because the rule is that an early operator end keeps paid-for credits.`
        );
      } else {
        explain.push(
          `Agreement "${offer.name}" was closed by an operator (ended_at is set), so it can never re-open the plan.`
        );
      }
    }

    /* The one date that governs a one-off account. */
    const liveEngagements = offerViews.filter(
      (item) => item.billingPeriod === "one-off" && item.status === "paid" && !item.endedAt && item.computedEnd && new Date(item.computedEnd) > now
    );
    const latestLiveEnd = liveEngagements.length
      ? liveEngagements.reduce(
          (latest, item) => (new Date(item.computedEnd) > new Date(latest) ? item.computedEnd : latest),
          liveEngagements[0].computedEnd
        )
      : null;
    if (sub?.one_off_carrier) {
      const carrierEnd = sub.current_period_end || null;
      if (latestLiveEnd && carrierEnd && Math.abs(new Date(carrierEnd) - new Date(latestLiveEnd)) > 1000) {
        explain.push(
          `The one-off carrier row shows ${new Date(carrierEnd).toISOString()}, but the true latest live engagement ends ${new Date(latestLiveEnd).toISOString()}. The engagement end governs; run \"Check this account\" to align the row.`
        );
      } else if (latestLiveEnd) {
        explain.push(
          `The one-off carrier row ends ${new Date(latestLiveEnd).toISOString()}, the true latest live engagement end. That single date governs the row.`
        );
      } else {
        explain.push("The one-off carrier row has no live engagement left, so it is closing.");
      }
    }

    /* What the stored balance can pay for right now, said plainly. */
    const standardPlanActive =
      Boolean(sub) &&
      paidStatus &&
      periodOpen &&
      !sub.custom_plan &&
      !sub.one_off_carrier;
    const liveAgreements = offerViews.filter((item) => item.live);
    const monthlyRoom = standardPlanActive
      ? Math.max(0, Number(sub.credit_limit || 0) - Math.max(0, Number(sub.credits_used || 0)))
      : 0;
    const bonus = Math.max(0, Number(sub?.bonus_credits || 0));
    const carried = Math.max(0, Number(sub?.carried_forward_credits || 0));
    const spendableNow = entitlement.ok === true ? monthlyRoom + bonus + carried : 0;
    let creditsState;
    if (entitlement.ok !== true) {
      creditsState =
        "Not spendable now. No standard plan and no custom agreement is active, so no AI credit can be spent. The balances are kept and become spendable again when a plan or agreement is paid for.";
    } else if (standardPlanActive && liveAgreements.length) {
      creditsState = `Spendable now on the standard plan "${sub.plan_name}" and on ${liveAgreements.length} live custom agreement(s). Each agreement's grant is spent separately, so ending one takes back only what that agreement has left.`;
    } else if (standardPlanActive) {
      creditsState = `Spendable now on the standard plan "${sub.plan_name}".`;
    } else {
      creditsState = `Spendable now on the live custom agreement(s): ${liveAgreements
        .map((item) => `"${item.name}" (ends ${new Date(item.computedEnd).toISOString()})`)
        .join(", ")}.`;
    }

    res.json({
      customer: { userId: user.id, name: user.full_name, email: user.email },
      serverNow: now.toISOString(),
      subscription: sub
        ? {
            storedStatus: sub.status,
            effectiveStatus,
            paidStatus,
            periodOpen,
            currentPeriodEnd: sub.current_period_end || null,
            startedAt: sub.started_at || null,
            periodStartAt: sub.period_start_at || null,
            updatedAt: sub.updated_at || null,
            cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
            aiEnabled: Boolean(sub.ai_enabled),
            planId: sub.plan_id,
            planName: sub.plan_name || sub.plan_id,
            oneOffCarrier: Boolean(sub.one_off_carrier),
            creditLimit: sub.credit_limit == null ? null : Number(sub.credit_limit),
            creditsUsed: Number(sub.credits_used || 0),
            creditsConsumed: Math.max(0, Number(sub.credits_used || 0)),
            carriedForwardCredits: Number(sub.carried_forward_credits || 0),
            bonusCredits: Number(sub.bonus_credits || 0),
            customOfferId: sub.custom_offer_id || null,
            customOfferExpiresAt: sub.custom_offer_expires_at || null,
          }
        : null,
      aiAccess: entitlement.ok === true,
      accessReason: entitlement.ok === true ? "" : entitlement.code || "SUBSCRIPTION_INACTIVE",
      /* The single date that governs a one-off carrier row, and whether the
         row currently agrees with it. */
      carrier: {
        rowEnd: sub?.current_period_end || null,
        latestLiveEnd,
        aligned:
          !latestLiveEnd ||
          !sub?.current_period_end ||
          Math.abs(new Date(latestLiveEnd) - new Date(sub.current_period_end)) <= 1000,
      },
      /* What the balance means right now, by source. */
      credits: {
        spendableNow,
        state: creditsState,
        standardPlanActive,
        liveAgreementCount: liveAgreements.length,
        sources: [
          ...(standardPlanActive
            ? [
                {
                  name: `Standard plan "${sub.plan_name}" — this period's unused allowance`,
                  credits: monthlyRoom,
                  spendable: entitlement.ok === true,
                },
              ]
            : []),
          ...liveAgreements.map((item) => ({
            name: `Agreement "${item.name}" grant — spent only by this agreement`,
            credits: Math.max(0, Number(item.creditsRemaining ?? item.credits ?? 0)),
            spendable: entitlement.ok === true,
          })),
          { name: "Purchased credits (never expire while the account is kept)", credits: bonus, spendable: entitlement.ok === true },
          {
            name: "Carried-forward credits (only usable inside a paid plan)",
            credits: carried,
            spendable: entitlement.ok === true,
          },
        ],
      },
      explain,
      offers: offerViews,
    });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the customer id." });
    }
    next(error);
  }
});

/* Re-sync ONE account against its real payments and agreement dates. Dry run
   by default: it reports the changes first, and only `dryRun: false` applies
   them. Never touches a verified payment, an operator's stated activation, an
   administrator account or a credit balance. */
router.post("/subscriptions/:userId/resync", async (req, res, next) => {
  try {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const body = z
      .object({ dryRun: z.boolean().optional().default(true) })
      .parse(req.body || {});
    const { resyncAccountPlans } = await import("../plan-repair.js");
    const result = await resyncAccountPlans({ userId, dryRun: body.dryRun });
    if (!result.ok) return res.status(404).json({ error: result.message, code: result.code });
    if (!body.dryRun) {
      await logAudit({
        actorId: req.user.id,
        action: "account.resync",
        target: userId,
        meta: { actions: result.actions },
      });
    }
    const access = await subscriptionEntitlement(userId, "website_ai");
    res.json({ ...result, aiAccess: access.ok === true, accessReason: access.ok === true ? "" : access.code });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the request." });
    }
    next(error);
  }
});

router.post("/subscriptions/:userId/cancel", async (req, res, next) => {
  try {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        mode: z.enum(["end_of_period", "immediately"]),
        service: z.enum(["website_ai", "whatsapp_ai"]).default("website_ai"),
      })
      .refine((data) => data.mode, { message: "Choose a cancellation mode." })
      .parse(req.body || {});

    const sub = await one("select * from subscriptions where user_id = $1", [userId]);
    if (!sub) return res.status(404).json({ error: "Subscription not found." });

    if (sub.status === "canceled") {
      return res.status(409).json({ error: "This subscription is already cancelled." });
    }

    if (body.mode === "end_of_period") {
      /* Option A: cancel at end of billing period.
         Stop the next renewal but keep the service active until the paid
         period expires. Do NOT block the service - the widget keeps working.
         Uses the shared helper so the customer is notified exactly as they
         would be from their own dashboard. */
      const { cancelService } = await import("../cancellation.js");
      await cancelService(userId, body.service, { notify: true });
      await logAudit({
        actorId: req.user.id,
        action: "subscription.cancel_at_period_end",
        target: userId,
        meta: { service: body.service, mode: "end_of_period", currentPeriodEnd: sub.current_period_end },
      });
      res.json({
        ok: true,
        subscription: {
          userId,
          planId: sub.plan_id,
          status: "canceled",
          currentPeriodEnd: sub.current_period_end,
          cancelAtPeriodEnd: true,
        },
        message: `Cancellation scheduled. The ${body.service === "website_ai" ? "Website AI Assistant" : "WhatsApp AI Automation"} stays available until ${new Date(sub.current_period_end).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}, then becomes unavailable. The next renewal has been stopped.`,
      });
    } else {
      /* Option B: cancel immediately.
         Block the service right now AND stop renewal. */
      const { cancelServiceImmediately } = await import("../cancellation.js");
      const result = await cancelServiceImmediately(userId, body.service, { notify: true });
      await logAudit({
        actorId: req.user.id,
        action: "subscription.cancel_immediately",
        target: userId,
        meta: { service: body.service, mode: "immediately" },
      });
      res.json({
        ok: true,
        subscription: {
          userId,
          planId: sub.plan_id,
          status: "canceled",
          currentPeriodEnd: sub.current_period_end,
          cancelAtPeriodEnd: true,
        },
        message: `Cancelled immediately. The ${body.service === "website_ai" ? "Website AI Assistant" : "WhatsApp AI Automation"} is no longer available. AI responses are blocked. Your account, configuration, conversations and billing records are preserved. The customer can reactivate from their dashboard at any time.`,
      });
    }
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the details." });
    }
    next(error);
  }
});

router.patch("/subscriptions/:userId", async (req, res, next) => {
  try {
    const body = z
      .object({
        status: z.enum(["active", "past_due", "expired", "deactivated"]).optional(),
        planId: z.string().trim().min(1).max(60).optional(),
        /* Enterprise staff allowance is agreed per account; no number is
           invented by the platform. null clears it. */
        staffAllowance: z.coerce.number().int().min(0).max(1000).nullable().optional(),
        /* Required when "Active" is granted without a verified payment, so a
           complimentary or manual activation is attributable. */
        reason: z.string().trim().max(300).optional().default(""),
        service: z.enum(["website_ai", "whatsapp_ai"]).optional().default("website_ai"),
        /* The exact agreement the operator acted on. A custom plan is never
           expired or reactivated by the customer id alone. */
        agreementId: z.string().uuid().optional(),
      })
      .refine(
        (data) => data.status || data.planId || data.staffAllowance !== undefined || data.agreementId,
        { message: "Choose a status, a plan or a staff allowance." }
      )
      .parse(req.body || {});

    const userId = z.string().uuid().parse(req.params.userId);
    const existing = await one("select * from subscriptions where user_id = $1", [userId]);
    if (!existing) return res.status(404).json({ error: "Subscription not found." });

    const nextPlanId = body.planId || existing.plan_id;
    const plan = await one("select * from plans where id = $1", [nextPlanId]);
    if (!plan) return res.status(400).json({ error: "That plan does not exist." });
    const account = await one("select suspended_at from users where id = $1", [userId]);

    /* Manual deactivation from Admin -> Subscriptions is the same full stop as
       Admin -> Users. It is not expiry: no agreement is ended and no credit is
       withdrawn. */
    if (body.status === "deactivated" && !body.agreementId) {
      const result = await deactivateAccount(userId, { reason: body.reason || "Deactivated by operator" });
      if (!result.ok) return res.status(404).json({ error: result.message });
      await logAudit({
        actorId: req.user.id,
        action: "account.deactivate",
        target: userId,
        meta: { reason: body.reason || "", already: Boolean(result.already), source: "subscriptions" },
      });
      return res.json({
        ok: true,
        subscription: { userId, status: "deactivated", aiAccess: false },
        already: Boolean(result.already),
        noticeSent: Boolean(result.noticeSent),
        message: result.message,
      });
    }

    /* Active on a deactivated account restores it in one step, with no second
       repair. */
    if (body.status === "active" && !body.agreementId && (existing.status === "deactivated" || account?.suspended_at)) {
      const result = await reactivateAccount(userId);
      await logAudit({
        actorId: req.user.id,
        action: "account.reactivate",
        target: userId,
        meta: { reason: body.reason || "", source: "subscriptions" },
      });
      const access = await subscriptionEntitlement(userId, "website_ai");
      return res.json({
        ok: true,
        subscription: { userId, status: "active", aiAccess: access.ok === true },
        message: `${result.message} Website AI access is ${access.ok ? "enabled" : `blocked (${access.code})`}.`,
      });
    }

    /* A selected agreement is ended or restored on its own. No other
       agreement, plan, credit balance or service is changed. */
    if (body.agreementId && body.status === "expired") {
      const { endAgreement } = await import("../plan-expiry.js");
      const result = await endAgreement(userId, body.agreementId);
      if (!result.ok) return res.status(404).json({ error: result.message, code: result.code });
      await logAudit({
        actorId: req.user.id,
        action: "agreement.expire",
        target: body.agreementId,
        meta: {
          userId,
          offerId: body.agreementId,
          name: result.offer?.name,
          billingPeriod: result.offer?.billing_period,
          alreadyEnded: result.alreadyEnded,
          endedEarly: Boolean(result.endedEarly),
          creditsKept: result.kept || 0,
          withdrawnCredits: result.withdrawn,
          replacedBy: result.plan,
          reason: body.reason || "",
        },
      });
      const access = await subscriptionEntitlement(userId, "website_ai");
      return res.json({
        ok: true,
        agreement: { id: body.agreementId, ended: true, alreadyEnded: Boolean(result.alreadyEnded) },
        replacedBy: result.plan,
        aiAccess: access.ok === true,
        message: result.alreadyEnded
          ? `Agreement "${result.offer?.name}" was already ended. Nothing changed.`
          : `Agreement "${result.offer?.name}" ended${result.endedEarly ? " early by operator" : ""}. ${result.withdrawn ? `${result.withdrawn.toLocaleString("en-GB")} unused credits were withdrawn because the agreement reached its agreed end. ` : ""}${result.kept ? `${result.kept.toLocaleString("en-GB")} granted credits were kept, because an early operator end keeps paid-for credits. ` : ""}Its services stopped. The standard plan and other agreements were not changed.`,
      });
    }
    if (body.agreementId && body.status === "active") {
      const { reactivateAgreement } = await import("../plan-expiry.js");
      const result = await reactivateAgreement(userId, body.agreementId);
      if (!result.ok) return res.status(404).json({ error: result.message, code: result.code });
      await logAudit({
        actorId: req.user.id,
        action: "agreement.reactivate",
        target: body.agreementId,
        meta: {
          userId,
          offerId: body.agreementId,
          name: result.offer?.name,
          billingPeriod: result.offer?.billing_period,
          alreadyActive: result.alreadyActive,
          restoredCredits: result.restored,
          reason: body.reason || "",
        },
      });
      const access = await subscriptionEntitlement(userId, "website_ai");
      return res.json({
        ok: true,
        agreement: { id: body.agreementId, active: true, alreadyActive: Boolean(result.alreadyActive) },
        aiAccess: access.ok === true,
        message: result.alreadyActive
          ? `Agreement "${result.offer?.name}" is already active. Nothing changed.`
          : `Agreement "${result.offer?.name}" reactivated. ${result.restored ? `${result.restored.toLocaleString("en-GB")} withdrawn credits were restored once. ` : ""}Other agreements and purchased credits were not changed.`,
      });
    }

    /* An administrator may only make an account paid when the money is on
       record, or when they explicitly grant it (complimentary, trial, manual)
       with a stated reason. A dropdown change alone must never turn an unpaid
       or unverified invoice into a paid subscription. */
    let periodExtended = false;
    let activationBasis = "";
    let nextPeriodEnd = existing.current_period_end;
    if (body.status === "active") {
      const verified = await one(
        `select id, reference, verified_at
           from payments
          where user_id = $1 and status = 'paid' and kind <> 'credits'
          order by verified_at desc nulls last
          limit 1`,
        [userId]
      );
      if (!verified && !body.reason) {
        return res.status(400).json({
          error:
            "This account has no verified plan payment. To activate it anyway, record a reason (for example a complimentary month or a bank transfer verified outside the platform).",
          code: "ACTIVATION_REASON_REQUIRED",
        });
      }
      activationBasis = verified
        ? `verified payment ${verified.reference || verified.id}`
        : `manual activation: ${body.reason}`;

      /* Reactivating a lapsed period opens a fresh paid period. An account
         that is already inside its period keeps the same end date, so a
         repeated activation cannot add free time or duplicate credits. */
      if (new Date(existing.current_period_end) <= new Date()) {
        nextPeriodEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
        periodExtended = true;
      }
    }

    /* A custom plan or one-off carrier is a container for agreements, so it
       is never expired by the customer id alone. The caller must name the
       agreement; that path already returned above. */
    if (body.status === "expired") {
      if (plan.custom || plan.one_off_carrier) {
        return res.status(400).json({
          error:
            "Choose the specific agreement to expire. This plan holds negotiated agreements, and expiring the account would end all of them.",
          code: "AGREEMENT_REQUIRED",
        });
      }
      const { endSubscriptionNow } = await import("../plan-expiry.js");
      await endSubscriptionNow(userId);
    }

    const updated = await one(
      `update subscriptions
          set status = coalesce($2, status),
              plan_id = coalesce($3, plan_id),
              staff_allowance = case when $4::boolean then $5::integer else staff_allowance end,
              current_period_end = case when $6::boolean then $7::timestamptz else current_period_end end,
              cancel_at_period_end = case when $2::text = 'active' then false else cancel_at_period_end end,
              updated_at = now()
        where user_id = $1
        returning *`,
      [
        userId,
        body.status || null,
        body.planId || null,
        body.staffAllowance !== undefined,
        body.staffAllowance ?? null,
        periodExtended,
        nextPeriodEnd,
      ]
    );

    /* Agreements are not reopened here. Reactivating one is done by its own
       agreement id above, so activating an account never restores a
       different agreement that an operator ended. */

    /* Selecting Active restores the service the administrator is activating.
       The other service keeps its own independent state. */
    if (body.status === "active") {
      await unblockService(userId, body.service);
    }

    const access = await subscriptionEntitlement(userId, "website_ai");
    const until = new Date(updated.current_period_end).toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
    const accessState = access.ok
      ? `Website AI access is enabled until ${until}.`
      : `Website AI access is blocked (${access.code}).`;

    let message;
    if (body.status === "active") {
      message = periodExtended
        ? `Activated — status active, new 30-day period ending ${until} (${activationBasis}). ${accessState}`
        : `Status active — the existing paid period ending ${until} is unchanged (${activationBasis}). ${accessState}`;
    } else if (body.status === "expired") {
      message = `Status changed from ${existing.status} to expired. ${accessState} The paid period and any running engagement were closed, and unspent granted credits were withdrawn. The record and payments are unchanged; a new verified payment re-opens the plan.`;
    } else if (body.status) {
      message = `Status changed from ${existing.status} to ${updated.status}. ${accessState} The record, payments and credits are unchanged.`;
    } else if (body.planId) {
      message = `Plan changed to ${plan.name}. ${accessState} Used and purchased credits are unchanged.`;
    } else {
      message = `Staff allowance updated. ${accessState}`;
    }

    await logAudit({
      actorId: req.user.id,
      action: "subscription.update",
      target: userId,
      meta: {
        previousStatus: existing.status,
        status: updated.status,
        previousPlanId: existing.plan_id,
        planId: updated.plan_id,
        previousPeriodEnd: existing.current_period_end,
        currentPeriodEnd: updated.current_period_end,
        staffAllowance: updated.staff_allowance ?? null,
        reason: body.reason || "",
        activationBasis: activationBasis || null,
        aiAccess: access.ok === true,
      },
    });

    res.json({
      ok: true,
      subscription: {
        userId: updated.user_id,
        planId: updated.plan_id,
        status: updated.status,
        currentPeriodEnd: updated.current_period_end,
        blockedServices: Array.isArray(updated.blocked_services) ? updated.blocked_services : [],
        aiAccess: access.ok === true,
      },
      previousStatus: existing.status,
      message,
    });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the details." });
    }
    next(error);
  }
});

router.post("/payments/:id/refund", async (req, res, next) => {
  try {
    const body = z
      .object({
        amount: z.coerce.number().positive().optional(),
        reason: z.string().trim().max(300).optional().default(""),
      })
      .parse(req.body || {});

    const payment = await one("select * from payments where id = $1", [req.params.id]);
    if (!payment) return res.status(404).json({ error: "Payment not found." });
    if (payment.status !== "paid") {
      return res.status(400).json({ error: "Only a verified payment can be refunded." });
    }
    const existing = await one("select id from refunds where payment_id = $1", [payment.id]);
    if (existing) return res.status(409).json({ error: "This payment has already been refunded." });

    const amount = Number(body.amount || payment.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > Number(payment.amount)) {
      return res.status(400).json({ error: "Refund amount must be between 0 and the payment amount." });
    }

    const refund = await one(
      `insert into refunds (payment_id, user_id, amount, currency, reason, refunded_by)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (payment_id) do nothing
       returning *`,
      [payment.id, payment.user_id, amount, payment.currency || "USD", body.reason || "Operator refund", req.user.id]
    );
    if (!refund) return res.status(409).json({ error: "This payment has already been refunded." });

    await query("update payments set status = 'refunded' where id = $1", [payment.id]);
    await logAudit({
      actorId: req.user.id,
      action: "payment.refund",
      target: payment.id,
      meta: { amount, currency: payment.currency, reason: body.reason || "" },
    });
    await createNotification({
      userId: payment.user_id,
      kind: "billing",
      title: "Refund recorded",
      body: `${payment.currency || "USD"} ${amount.toFixed(2)} was refunded for invoice ${payment.reference || payment.id}.`,
      link: "/dashboard?tab=subscriptions",
      dedupeKey: `refund:${payment.id}`,
      emailSubject: "Your refund has been recorded",
      emailText: `A refund of ${payment.currency || "USD"} ${amount.toFixed(2)} has been recorded for invoice ${payment.reference || payment.id}.`,
    }).catch(() => {});

    res.json({ ok: true, refund: { id: refund.id, amount, currency: refund.currency }, message: "Refund recorded." });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the refund details." });
    }
    next(error);
  }
});

/* ---- Custom requests ---------------------------------------------------- */
router.get("/custom-requests", async (req, res, next) => {
  try {
    const status = String(req.query.status || "");
    const rows = await query(
      `select r.*, u.full_name as customer_name, u.email as customer_email,
              (select count(*)::int from custom_offers o where o.request_id = r.id) as offer_count
         from custom_requests r
         join users u on u.id = r.user_id
        where ($1 = '' or r.status = $1)
        order by r.updated_at desc limit 100`,
      [status]
    );
    res.json({
      requests: rows.map((row) => ({
        id: row.id, title: row.title, kind: row.kind, product: row.product, status: row.status,
        requirements: row.requirements, expectedUsage: row.expected_usage, budget: row.budget,
        billingPreference: row.billing_preference, websites: row.websites, whatsappNumbers: row.whatsapp_numbers,
        employeeCount: row.employee_count,
        adminNotes: row.admin_notes, assignedTo: row.assigned_to, offerCount: row.offer_count,
        customer: { id: row.user_id, name: row.customer_name, email: row.customer_email },
        createdAt: row.created_at, updatedAt: row.updated_at,
      })),
    });
  } catch (error) { next(error); }
});

router.get("/custom-requests/:id", async (req, res, next) => {
  try {
    const request = await one(
      `select r.*, u.full_name as customer_name, u.email as customer_email
         from custom_requests r join users u on u.id = r.user_id where r.id = $1`,
      [req.params.id]
    );
    if (!request) return res.status(404).json({ error: "Request not found." });
    const offers = await query(
      "select * from custom_offers where request_id = $1 order by created_at desc",
      [request.id]
    );
    res.json({
      request: {
        id: request.id, title: request.title, kind: request.kind, product: request.product,
        status: request.status, requirements: request.requirements, expectedUsage: request.expected_usage,
        budget: request.budget, billingPreference: request.billing_preference, websites: request.websites,
        whatsappNumbers: request.whatsapp_numbers, employeeCount: request.employee_count,
        adminNotes: request.admin_notes, assignedTo: request.assigned_to,
        contactName: request.contact_name, businessName: request.business_name, email: request.email, phone: request.phone,
        customer: { id: request.user_id, name: request.customer_name, email: request.customer_email },
        createdAt: request.created_at, updatedAt: request.updated_at,
      },
      offers: offers.map((offer) => ({
        id: offer.id, name: offer.name, description: offer.description, price: Number(offer.price),
        currency: offer.currency, billingPeriod: offer.billing_period, credits: offer.credits,
        customerLimit: offer.customer_limit, websiteLimit: offer.website_limit,
        assistantLimit: offer.assistant_limit == null ? null : Number(offer.assistant_limit),
        staffAllowance: offer.staff_allowance == null ? null : Number(offer.staff_allowance),
        termDays: offer.term_days, termEndsAt: offer.term_ends_at, activatedAt: offer.activated_at,
        startsOn: offer.starts_on || null,
        includedFeatures: offer.included_features, conditions: offer.conditions, status: offer.status,
        revisionNote: offer.revision_note, paymentId: offer.payment_id, expiresAt: offer.expires_at,
        createdAt: offer.created_at,
      })),
    });
  } catch (error) { next(error); }
});

router.patch("/custom-requests/:id", async (req, res, next) => {
  try {
    const body = z.object({
      status: z.enum(["pending", "reviewing", "offer_sent", "awaiting_customer", "approved", "rejected", "completed"]).optional(),
      adminNotes: z.string().trim().max(4000).optional(),
      assignedTo: z.string().trim().max(120).optional(),
    }).parse(req.body || {});
    const request = await one("select * from custom_requests where id = $1", [req.params.id]);
    if (!request) return res.status(404).json({ error: "Request not found." });
    const updated = await one(
      `update custom_requests
          set status = coalesce($2, status), admin_notes = coalesce($3, admin_notes),
              assigned_to = coalesce($4, assigned_to), updated_at = now()
        where id = $1 returning *`,
      [request.id, body.status ?? null, body.adminNotes ?? null, body.assignedTo ?? null]
    );
    await logAudit({ actorId: req.user.id, action: "custom_request.update", target: request.id, meta: body });
    if (body.status) {
      await createNotification({
        userId: request.user_id, kind: "project", title: `Custom request ${body.status.replace(/_/g, " ")}`,
        body: `Your request “${request.title}” is now ${body.status.replace(/_/g, " ")}.`,
        link: "/dashboard?tab=requests", dedupeKey: `creq:${request.id}:${body.status}:${Date.now()}`,
      }).catch(() => {});
    }
    res.json({ ok: true, request: { id: updated.id, status: updated.status }, message: "Request updated." });
  } catch (error) {
    if (error?.name === "ZodError") return res.status(400).json({ error: error.issues[0]?.message || "Check the update." });
    next(error);
  }
});

router.post("/custom-requests/:id/offers", async (req, res, next) => {
  try {
    const body = z.object({
      name: z.string().trim().min(3).max(160),
      description: z.string().trim().max(4000).default(""),
      /* Zero is allowed only for an offer the operator explicitly marks
         zero-cost; the checks below enforce that pairing. */
      price: z.coerce.number().min(0).max(1000000),
      currency: z.enum(["USD", "NGN"]).default("USD"),
      billingPeriod: z.enum(["one-off", "monthly", "annual"]).default("one-off"),
      credits: z.coerce.number().int().min(0).max(10000000).optional(),
      customerLimit: z.coerce.number().int().min(0).max(1000000).optional(),
      websiteLimit: z.coerce.number().int().min(0).max(10000).optional(),
      assistantLimit: z.coerce.number().int().min(0).max(10000).optional(),
      /* Employee / support-staff seat allowance agreed with the customer. Left
         empty it defaults to the number stated on the request. */
      staffAllowance: z.coerce.number().int().min(0).max(10000).optional(),
      zeroCost: z.boolean().default(false),
      includedFeatures: z.string().trim().max(2000).default(""),
      conditions: z.string().trim().max(2000).default(""),
      /* How long a paid one-off engagement runs. "For a day" is 1; left empty
         the 30-day default applies when the offer is paid. */
      termDays: z.coerce.number().int().min(1).max(3650).optional(),
      /* The operator picks the engagement start date and the last day the
         customer may accept. The two never cut each other short. */
      startDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the engagement start date.").optional(),
      validUntil: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the date the offer is valid until.").optional(),
      expiresInDays: z.coerce.number().int().min(1).max(120).default(14),
      send: z.boolean().default(true),
    }).parse(req.body || {});
    const request = await one("select * from custom_requests where id = $1", [req.params.id]);
    if (!request) return res.status(404).json({ error: "Request not found." });
    if (request.status === "approved") return res.status(400).json({ error: "This request is already approved." });

    if (body.zeroCost && Number(body.price) !== 0) {
      return res.status(400).json({ error: "A zero-cost offer must have a price of 0." });
    }
    if (!body.zeroCost && Number(body.price) <= 0) {
      return res.status(400).json({ error: "Set a price, or explicitly mark the offer zero-cost." });
    }
    const staffAllowance = body.staffAllowance ?? (request.employee_count == null ? null : Number(request.employee_count));
    const offer = await one(
      `insert into custom_offers
         (request_id, name, description, price, currency, billing_period, credits, customer_limit,
          website_limit, assistant_limit, staff_allowance, zero_cost, included_features, conditions,
          term_days, starts_on, expires_at, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::date,
               case when $17::text = '' then now() + ($18 || ' days')::interval
                    else ($17::text || 'T23:59:59.999Z')::timestamptz end,
               $19)
       returning *`,
      [request.id, body.name, body.description, body.price, body.currency, body.billingPeriod,
       body.credits ?? null, body.customerLimit ?? null, body.websiteLimit ?? null,
       body.assistantLimit ?? null, staffAllowance, body.zeroCost,
       body.includedFeatures, body.conditions,
       body.billingPeriod === "one-off" ? body.termDays ?? null : null,
       body.billingPeriod === "one-off" ? body.startDate ?? null : null,
       body.validUntil ?? "", String(body.expiresInDays), body.send ? "sent" : "draft"]
    );
    if (body.send) {
      await query("update custom_requests set status = 'offer_sent', updated_at = now() where id = $1", [request.id]);
      await createNotification({
        userId: request.user_id, kind: "project", title: "You have a new offer",
        body: `${offer.name} — ${offer.currency} ${Number(offer.price).toFixed(2)}. Review and accept it from Custom requests.`,
        link: "/dashboard?tab=requests", dedupeKey: `offer:${offer.id}`,
      }).catch(() => {});
    }
    await logAudit({ actorId: req.user.id, action: "custom_request.offer", target: request.id, meta: { offerId: offer.id, price: body.price, currency: body.currency, staffAllowance } });
    res.status(201).json({ ok: true, offer: { id: offer.id, status: offer.status }, message: body.send ? "Offer sent." : "Draft saved." });
  } catch (error) {
    if (error?.name === "ZodError") return res.status(400).json({ error: error.issues[0]?.message || "Check the offer." });
    next(error);
  }
});

router.patch("/custom-requests/:id/offers/:offerId", async (req, res, next) => {
  try {
    const body = z.object({ action: z.enum(["send", "withdraw"]) }).parse(req.body || {});
    const offer = await one("select * from custom_offers where id = $1 and request_id = $2", [
      req.params.offerId, req.params.id,
    ]);
    if (!offer) return res.status(404).json({ error: "Offer not found." });
    if (["paid", "accepted"].includes(offer.status)) {
      return res.status(400).json({ error: "An accepted or paid offer cannot be changed." });
    }
    const status = body.action === "send" ? "sent" : "withdrawn";
    await query("update custom_offers set status = $2, updated_at = now() where id = $1", [offer.id, status]);
    if (status === "sent") {
      await query("update custom_requests set status = 'offer_sent', updated_at = now() where id = $1", [offer.request_id]);
    }
    await logAudit({ actorId: req.user.id, action: `custom_request.offer.${body.action}`, target: offer.request_id, meta: { offerId: offer.id } });
    res.json({ ok: true, message: status === "sent" ? "Offer sent." : "Offer withdrawn." });
  } catch (error) {
    if (error?.name === "ZodError") return res.status(400).json({ error: "Choose send or withdraw." });
    next(error);
  }
});

/* ---- Financial analytics, notifications and integrations ---------------- */
router.get("/revenue", async (req, res, next) => {
  try {
    const { days, from, to } = rangeFrom(req.query);
    const report = await revenueReport(from, to);
    res.json({ ...report, days });
  } catch (error) {
    next(error);
  }
});

router.get("/revenue/export.csv", async (req, res, next) => {
  try {
    const { days, from, to } = rangeFrom(req.query);
    const report = await revenueReport(from, to);
    const lines = [
      ["Section", "Label", "Value", "Currency"],
      ["Summary", "Period (days)", String(days), ""],
      ["Summary", "Collected in period", report.revenue.collectedInRange.toFixed(2), "USD"],
      ["Summary", "Collected all time", report.revenue.collectedAllTime.toFixed(2), "USD"],
      ["Summary", "Monthly recurring revenue", report.revenue.mrr.toFixed(2), "USD"],
      ["Summary", "Active paying customers", String(report.revenue.activePayingCustomers), ""],
      ["Summary", "Pending payments", String(report.payments.pending), ""],
      ["Summary", "Failed payments", String(report.payments.failed), ""],
      ["Summary", "New customers in period", String(report.customers.newInRange), ""],
      ["Summary", "AI credits used", String(report.usage.creditsUsed), ""],
      ...report.byPlan.map((row) => ["Plan revenue", row.name, row.usd.toFixed(2), "USD"]),
      ...report.byKind.map((row) => ["Payment type", row.kind, row.usd.toFixed(2), "USD"]),
      ...report.byMonth.map((row) => ["Monthly revenue", row.month, row.usd.toFixed(2), "USD"]),
    ];
    const csv = lines.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(",")).join("\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="sbd-revenue-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  } catch (error) {
    next(error);
  }
});

router.get("/notifications", async (req, res, next) => {
  try {
    const items = await notificationFeed(req.user.id);
    res.json({ notifications: items, unread: items.filter((item) => !item.read).length });
  } catch (error) {
    next(error);
  }
});

router.post("/notifications/read", async (req, res, next) => {
  try {
    const marked = await markNotificationsRead(req.user.id, req.body?.keys);
    res.json({ marked });
  } catch (error) {
    next(error);
  }
});

/* This admin's own alert settings. They are stored on the account, so they
   survive a reload and a deploy, and they never affect another admin or a
   customer. */
router.get("/notification-settings", async (req, res, next) => {
  try {
    res.json({
      settings: adminNotificationSettings(req.user),
      types: Object.entries(ADMIN_ALERT_TYPES).map(([key, label]) => ({ key, label })),
      channels: [
        { key: "push", label: "Push" },
        { key: "inApp", label: "In-app" },
        { key: "email", label: "Email" },
      ],
    });
  } catch (error) {
    next(error);
  }
});

router.patch("/notification-settings", async (req, res, next) => {
  try {
    const patch = z.record(z.string(), z.record(z.string(), z.boolean())).parse(req.body || {});
    const settings = await saveAdminNotificationSettings(req.user.id, patch);
    const now = new Date();
    res.json({
      settings,
      savedAt: now.toISOString(),
      message: `Notification settings saved at ${now.toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
      })}.`,
    });
  } catch (error) {
    next(error);
  }
});

router.get("/audit", async (req, res, next) => {
  try {
    const rows = await query(
      `select a.id, a.action, a.target, a.meta, a.created_at, u.full_name, u.email
         from audit_log a left join users u on u.id = a.actor_id
        order by a.created_at desc limit 100`
    );
    res.json({
      entries: rows.map((row) => ({
        id: row.id,
        action: row.action,
        target: row.target,
        meta: row.meta,
        createdAt: row.created_at,
        actor: row.email ? `${row.full_name} (${row.email})` : "system",
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/integrations", (req, res) => {
  res.json({ integrations: integrationStatus() });
});

/* ---------- Customer reviews ---------- */
/* Pending reviews come first, then published ones, each with the customer, the
   plan or service, the stars, the text and when it arrived. */
router.get("/reviews", async (req, res, next) => {
  try {
    res.json(await adminReviewList());
  } catch (error) {
    next(error);
  }
});

router.post("/reviews/:id/approve", async (req, res, next) => {
  try {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const review = await setReviewStatus(id, "approved", req.user.id);
    await logAudit({ actorId: req.user.id, action: "review.approve", target: `review:${id}`, meta: { stars: review.stars } });
    res.json({ review, message: "Review approved. It is now shown on the website." });
  } catch (error) {
    next(error);
  }
});

router.post("/reviews/:id/hide", async (req, res, next) => {
  try {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const review = await setReviewStatus(id, "hidden", req.user.id);
    await logAudit({ actorId: req.user.id, action: "review.hide", target: `review:${id}`, meta: { stars: review.stars } });
    res.json({ review, message: "Review hidden. It no longer shows on the website." });
  } catch (error) {
    next(error);
  }
});

/* One button on a paid, completed project: email the customer a single-use
   review link. No account is created and no sign-in is asked for. */
router.post("/projects/:id/review-invite", async (req, res, next) => {
  try {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const result = await createProjectReviewInvite(id, req.user);
    await logAudit({ actorId: req.user.id, action: "review.invite", target: `project:${id}`, meta: { delivered: result.delivered } });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

export default router;
