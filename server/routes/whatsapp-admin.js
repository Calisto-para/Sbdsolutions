import express from "express";
import { z } from "zod";
import { one, query } from "../db.js";
import { requireAdmin } from "../auth.js";
import { logAudit } from "../audit.js";
import {
  WHATSAPP_CHANNEL,
  listWhatsappPlans,
  maySendWhatsappReply,
  whatsappChannelWithPlan,
  whatsappPlanView,
} from "../whatsapp.js";

/* Operator controls for the provider-free WhatsApp channel. Turning the
   channel on is an operator action: it picks one of the WhatsApp plans and
   records the business number. No provider is contacted. */
const router = express.Router();
router.use(requireAdmin);

async function channelRow(userId) {
  return whatsappChannelWithPlan(userId);
}

async function channelView(row) {
  const limitsPlan = {
    id: row.plan_id,
    name: row.plan_name,
    price: row.plan_price,
    currency: row.plan_currency,
    custom: row.plan_custom,
    billing_note: row.plan_billing_note,
    reply_limit: row.plan_reply_limit,
    customer_limit: row.plan_customer_limit,
  };
  const plan = whatsappPlanView(limitsPlan);
  const decision = await maySendWhatsappReply(row.user_id);
  return {
    userId: row.user_id,
    customer: row.full_name,
    email: row.email,
    businessName: row.business_name || "",
    businessNumber: row.business_number,
    status: row.status,
    stoppedReason: row.stopped_reason || "",
    plan,
    repliesUsed: Number(row.replies_used || 0),
    repliesLeft:
      plan.replyLimit == null ? null : Math.max(0, plan.replyLimit - Number(row.replies_used || 0)),
    customersUsed: Number(row.customers_used || 0),
    customersLeft:
      plan.customerLimit == null
        ? null
        : Math.max(0, plan.customerLimit - Number(row.customers_used || 0)),
    canReply: decision.allowed,
    reason: decision.reason,
    canReplyCode: decision.code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

router.get("/", async (req, res, next) => {
  try {
    const [rows, plans] = await Promise.all([
      query(
        `select c.*, u.full_name, u.email, u.business_name,
                p.name as plan_name, p.price as plan_price, p.currency as plan_currency,
                p.custom as plan_custom, p.billing_note as plan_billing_note,
                p.reply_limit as plan_reply_limit, p.customer_limit as plan_customer_limit
           from whatsapp_channels c
           join users u on u.id = c.user_id
           join plans p on p.id = c.plan_id
          order by c.updated_at desc`
      ),
      listWhatsappPlans(),
    ]);
    res.json({
      channels: await Promise.all(rows.map(channelView)),
      plans: plans.map(whatsappPlanView),
    });
  } catch (error) {
    next(error);
  }
});

async function loadPlan(planId) {
  const plan = await one("select * from plans where id = $1 and channel_type = $2", [
    planId,
    WHATSAPP_CHANNEL,
  ]);
  return plan;
}

/* Turn WhatsApp on for one account, or update the plan and number of an
   already connected one. The monthly counters are kept across an update. */
router.post("/", async (req, res, next) => {
  try {
    const body = z
      .object({
        userId: z.string().uuid(),
        planId: z.string().trim().min(2).max(60),
        businessNumber: z.string().trim().min(5).max(40),
      })
      .parse(req.body || {});
    const user = await one("select id, full_name from users where id = $1", [body.userId]);
    if (!user) return res.status(404).json({ error: "That account was not found." });
    const plan = await loadPlan(body.planId);
    if (!plan) return res.status(400).json({ error: "Choose one of the WhatsApp plans." });

    await query(
      `insert into whatsapp_channels (user_id, plan_id, business_number, status, stopped_reason, restore_on_reactivate)
       values ($1, $2, $3, 'active', '', false)
       on conflict (user_id) do update
          set plan_id = excluded.plan_id,
              business_number = excluded.business_number,
              status = 'active',
              stopped_reason = '',
              restore_on_reactivate = false,
              updated_at = now()`,
      [body.userId, plan.id, body.businessNumber]
    );
    await logAudit({
      actorId: req.user.id,
      action: "whatsapp.enable",
      target: body.userId,
      meta: { planId: plan.id, businessNumber: body.businessNumber },
    });
    const row = await channelRow(body.userId);
    res.status(201).json({
      ok: true,
      channel: await channelView(row),
      message: `WhatsApp is on for ${user.full_name} on the ${plan.name} plan.`,
    });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the details." });
    }
    next(error);
  }
});

/* Change the plan or the number of a channel that is already on. */
router.patch("/:userId", async (req, res, next) => {
  try {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        planId: z.string().trim().min(2).max(60).optional(),
        businessNumber: z.string().trim().min(5).max(40).optional(),
      })
      .refine((data) => data.planId !== undefined || data.businessNumber !== undefined, {
        message: "Choose a plan or enter the business number.",
      })
      .parse(req.body || {});
    const existing = await channelRow(userId);
    if (!existing) return res.status(404).json({ error: "WhatsApp is not on for this account." });

    let plan = null;
    if (body.planId !== undefined) {
      plan = await loadPlan(body.planId);
      if (!plan) return res.status(400).json({ error: "Choose one of the WhatsApp plans." });
    }

    await query(
      `update whatsapp_channels
          set plan_id = coalesce($2, plan_id),
              business_number = coalesce($3, business_number),
              updated_at = now()
        where user_id = $1`,
      [userId, plan?.id ?? null, body.businessNumber ?? null]
    );
    await logAudit({
      actorId: req.user.id,
      action: "whatsapp.update",
      target: userId,
      meta: { planId: plan?.id || null, businessNumber: body.businessNumber || null },
    });
    res.json({
      ok: true,
      channel: await channelView(await channelRow(userId)),
      message: "WhatsApp settings saved. The used counters are unchanged.",
    });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the details." });
    }
    next(error);
  }
});

/* Reset the monthly reply counter. Used customers are a separate figure and
   are not changed by this action. */
router.post("/:userId/reset-replies", async (req, res, next) => {
  try {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const existing = await channelRow(userId);
    if (!existing) return res.status(404).json({ error: "WhatsApp is not on for this account." });
    await query(
      `update whatsapp_channels
          set replies_used = 0, period_started_at = now(), updated_at = now()
        where user_id = $1`,
      [userId]
    );
    await logAudit({
      actorId: req.user.id,
      action: "whatsapp.reset_replies",
      target: userId,
      meta: { previousRepliesUsed: Number(existing.replies_used || 0) },
    });
    res.json({
      ok: true,
      channel: await channelView(await channelRow(userId)),
      message: "The monthly WhatsApp reply counter is back to zero.",
    });
  } catch (error) {
    next(error);
  }
});

/* Stop the channel. This is the operator's own stop, so a later account
   reactivation does not bring it back by surprise. */
router.post("/:userId/stop", async (req, res, next) => {
  try {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const existing = await channelRow(userId);
    if (!existing) return res.status(404).json({ error: "WhatsApp is not on for this account." });
    await query(
      `update whatsapp_channels
          set status = 'stopped',
              stopped_reason = 'Stopped by the operator.',
              restore_on_reactivate = false,
              updated_at = now()
        where user_id = $1`,
      [userId]
    );
    await logAudit({
      actorId: req.user.id,
      action: "whatsapp.stop",
      target: userId,
      meta: { planId: existing.plan_id },
    });
    res.json({
      ok: true,
      channel: await channelView(await channelRow(userId)),
      message: "WhatsApp is stopped for this account.",
    });
  } catch (error) {
    next(error);
  }
});

export default router;
