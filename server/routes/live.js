import express from "express";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import { query, one } from "../db.js";
import { requireAuth } from "../auth.js";
import {
  STATUS,
  addSystemMessage,
  addSystemMessageOnce,
  broadcastMessage,
  broadcastStatus,
  findOwnedConversation,
  normalizeStatus,
  shapeMessage,
  statusLabel,
  supportState,
} from "../livechat.js";
import { subscribeBusinessAndUser } from "../realtime.js";
import {
  availabilityNow,
  expireWaitingRequests,
  getSupportSettings,
  saveSupportSettings,
  waitingCount,
} from "../support-settings.js";
import { permissionDenied, recordStaffActivity, resolveSupportActor } from "../staff.js";
import { eraseConversationData } from "../retention.js";
import { createNotification } from "../notify.js";
import { guardWritesOnActiveAccount } from "../access.js";

/* Live Chat inbox. Every query is scoped to the resolved tenant (the owner's
   id for an owner, the inviting business for an active staff member), so one
   business can never read, reply to or change another business's
   conversations. */
const router = express.Router();

const sendLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many messages. Please wait a minute and try again." },
});

router.use(requireAuth);
/* Resolves the business for this request. An owner gets their own id; an active
   staff member gets the business that invited them, never an id from the
   browser. */
router.use(resolveSupportActor);
/* Human support stops when the account has no paid plan or live agreement.
   Reading the inbox is kept; accepting, replying and changing state are not. */
router.use(guardWritesOnActiveAccount);

/* The queue views required by the support flow. Waiting excludes requests whose
   expected time elapsed (they move to missed), and missed is never resolved. */
const WAITING = `and c.status = 'human_requested' and c.human_expired_at is null`;
const MISSED = `and c.status = 'human_requested' and c.human_expired_at is not null`;

const FILTERS = {
  all: "",
  ai: `and c.status in ('ai_active', 'open')`,
  waiting: WAITING,
  requested: WAITING,
  missed: MISSED,
  human: `and c.status = 'human_active'`,
  resolved: `and c.status = 'resolved'`,
  unread: `and exists (
    select 1 from messages m
     where m.conversation_id = c.id and m.role = 'user'
       and m.created_at > c.owner_last_read_at
  )`,
};

const summaryShape = (row) => ({
  id: row.id,
  title: row.title,
  assistantId: row.assistant_id,
  assistantName: row.assistant_name,
  channel: row.channel,
  status: normalizeStatus(row.status),
  statusLabel: statusLabel(row.status),
  takeover: normalizeStatus(row.status) === STATUS.HUMAN,
  visitorName: row.visitor_name || "",
  visitorEmail: row.visitor_email || "",
  visitorPhone: row.visitor_phone || "",
  lastMessage: row.last_message || "",
  messageCount: Number(row.message_count || 0),
  unread: Number(row.unread || 0),
  assignedTo: row.human_assigned_to || null,
  assignedStaffMemberId: row.assigned_staff_member_id || null,
  requestedAt: row.human_requested_at || null,
  waitMinutes: row.human_wait_minutes ?? null,
  expiresAt: row.human_expires_at || null,
  expiredAt: row.human_expired_at || null,
  acceptedAt: row.human_accepted_at || null,
  contactedAt: row.human_contact_at || null,
  resolvedAt: row.resolved_at || null,
  /* 'owner' for Mark Resolved, 'customer' when the visitor ended the chat. */
  resolvedBy: row.resolved_by || "",
  contact: row.human_contact && Object.keys(row.human_contact).length ? row.human_contact : null,
  updatedAt: row.last_message_at || row.updated_at,
});

router.get("/summary", async (req, res, next) => {
  try {
    /* Lazy sweep: a request that passed its deadline becomes a missed request
       (and alerts the owner once) even if no timer is running. */
    await expireWaitingRequests(req.tenantOwnerId);
    const row = await one(
      `select
         count(*)::int as total,
         count(*) filter (where status in ('ai_active', 'open'))::int as ai,
         count(*) filter (where status = 'human_requested' and human_expired_at is null)::int as waiting,
         count(*) filter (where status = 'human_requested' and human_expired_at is not null)::int as missed,
         count(*) filter (where status = 'human_requested')::int as requested,
         count(*) filter (where status = 'human_active')::int as human,
         count(*) filter (where status = 'resolved')::int as resolved
       from conversations where user_id = $1`,
      [req.tenantOwnerId]
    );
    const unread = await one(
      `select count(*)::int as count
         from conversations c
        where c.user_id = $1
          and exists (select 1 from messages m
                       where m.conversation_id = c.id and m.role = 'user'
                         and m.created_at > c.owner_last_read_at)`,
      [req.tenantOwnerId]
    );
    res.json({
      counts: {
        all: Number(row?.total || 0),
        ai: Number(row?.ai || 0),
        waiting: Number(row?.waiting || 0),
        missed: Number(row?.missed || 0),
        requested: Number(row?.requested || 0),
        human: Number(row?.human || 0),
        resolved: Number(row?.resolved || 0),
        unread: Number(unread?.count || 0),
      },
      /* The browser aligns its countdown to this clock, never its own. The
         timezone drives message timestamps in the thread, so the owner always
         reads them in the business's own time. */
      serverNow: new Date().toISOString(),
      timezone: (await getSupportSettings(req.tenantOwnerId)).timezone || "UTC",
    });
  } catch (error) {
    next(error);
  }
});

router.get("/conversations", async (req, res, next) => {
  try {
    await expireWaitingRequests(req.tenantOwnerId);
    const filter = FILTERS[String(req.query.filter || "all")] ?? FILTERS.all;
    const q = `%${String(req.query.q || "").trim().replace(/[%_]/g, "")}%`;
    /* A representative without the "view whole queue" permission sees the
       waiting requests (to accept) plus the conversations already theirs —
       never another colleague's private threads. The owner sees everything. */
    const staffScope =
      req.staff && !req.staffPermissions.canViewAllQueue
        ? `and (c.status = 'human_requested' or c.assigned_staff_member_id = $3::uuid or c.human_assigned_to = $4::uuid)`
        : "";
    const rows = await query(
      `select c.*, a.name as assistant_name,
              (select count(*)::int from messages m where m.conversation_id = c.id) as message_count,
              (select m.content from messages m where m.conversation_id = c.id
                order by m.created_at desc limit 1) as last_message,
              (select count(*)::int from messages m
                where m.conversation_id = c.id and m.role = 'user'
                  and m.created_at > c.owner_last_read_at) as unread
         from conversations c
         join assistants a on a.id = c.assistant_id
        where c.user_id = $1
          and ($2 = '%%' or c.title ilike $2 or c.visitor_name ilike $2
               or c.visitor_email ilike $2 or c.visitor_phone ilike $2
               or exists (select 1 from messages m where m.conversation_id = c.id and m.content ilike $2))
          ${filter} ${staffScope}
        order by
          case when c.status = 'human_requested' and c.human_expired_at is null then 0
               when c.status = 'human_requested' then 1
               when c.status = 'human_active' then 2 else 3 end,
          coalesce(c.human_requested_at, c.last_message_at, c.updated_at) desc
        limit 200`,
      staffScope
        ? [req.tenantOwnerId, q, req.staff.id, req.user.id]
        : [req.tenantOwnerId, q]
    );
    res.json({
      conversations: rows.map(summaryShape),
      serverNow: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
});

/* ---------- Human support settings (per business) ---------- */

router.get("/support-settings", async (req, res, next) => {
  try {
    const settings = await getSupportSettings(req.tenantOwnerId);
    /* `effective` explains the state visitors get right now, so an owner can
       never again see "Available" on this screen while the widget is closed by
       an unnoticed schedule. */
    res.json({
      settings,
      effective: availabilityNow(settings),
      waiting: await waitingCount(req.tenantOwnerId),
      serverNow: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
});

router.put("/support-settings", async (req, res, next) => {
  try {
    /* Only the business owner may change availability and opening hours. */
    if (req.staff) return permissionDenied(res, "Only the business owner can change human support settings.");
    const body = z
      .object({
        availability: z.enum(["available", "temporarily_unavailable", "unavailable"]).optional(),
        expectedWaitMinutes: z.coerce.number().int().min(1).max(180).optional(),
        scheduleEnabled: z.boolean().optional(),
        scheduleOpen: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
        scheduleClose: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
        availableDays: z.array(z.coerce.number().int().min(0).max(6)).max(7).optional(),
        timezone: z.string().trim().min(1).max(64).optional(),
        maxWaiting: z.coerce.number().int().min(0).max(500).optional(),
      })
      .strict()
      .parse(req.body || {});
    const settings = await saveSupportSettings(req.tenantOwnerId, body);
    res.json({ settings, message: "Human support settings saved." });
  } catch (error) {
    next(error);
  }
});

router.get("/conversations/:id", async (req, res, next) => {
  try {
    const conversation = await findOwnedConversation(req.tenantOwnerId, req.params.id);
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });
    if (req.staff && !req.staffPermissions.canViewAllQueue &&
        conversation.status !== "human_requested" &&
        conversation.assigned_staff_member_id !== req.staff.id &&
        conversation.human_assigned_to !== req.user.id) {
      return permissionDenied(res, "This conversation is assigned to another representative.");
    }

    const [messages, assistant, lead, operator] = await Promise.all([
      query(
        `select id, role, author, content, client_id, status, created_at
           from messages where conversation_id = $1
          order by created_at asc limit 500`,
        [conversation.id]
      ),
      one("select id, name from assistants where id = $1", [conversation.assistant_id]),
      one("select * from leads where conversation_id = $1", [conversation.id]),
      conversation.human_assigned_to
        ? one("select id, full_name, email from users where id = $1", [conversation.human_assigned_to])
        : Promise.resolve(null),
    ]);

    /* Opening the thread clears its unread badge for this owner only. */
    await query(
      "update conversations set owner_last_read_at = now() where id = $1 and user_id = $2",
      [conversation.id, req.tenantOwnerId]
    );

    res.json({
      conversation: {
        ...summaryShape({ ...conversation, assistant_name: assistant?.name || "Assistant" }),
        visitor: {
          name: conversation.visitor_name || "",
          email: conversation.visitor_email || "",
          phone: conversation.visitor_phone || "",
          service: conversation.visitor_service || "",
          id: conversation.visitor_key || "",
        },
        assignedOperator: operator ? { id: operator.id, name: operator.full_name } : null,
        createdAt: conversation.created_at,
        resolvedAt: conversation.resolved_at || null,
        support: supportState(conversation),
      },
      serverNow: new Date().toISOString(),
      lead: lead
        ? {
            id: lead.id,
            name: lead.name,
            email: lead.email,
            phone: lead.phone,
            service: lead.service,
            status: lead.status,
            createdAt: lead.created_at,
          }
        : null,
      messages: messages.map(shapeMessage),
    });
  } catch (error) {
    next(error);
  }
});

/* Accept: the one action that answers a waiting visitor. It is a conditional
   update, so two operators (or two tabs) can never both win the same request.
   The countdown stops because the status is no longer human_requested. */
router.post("/conversations/:id/accept", async (req, res, next) => {
  try {
    const owned = await findOwnedConversation(req.tenantOwnerId, req.params.id);
    if (!owned) return res.status(404).json({ error: "Support request not found." });

    /* The conditional update is what stops two representatives (or two tabs)
       taking the same request: only one row transition can win. */
    const row = await one(
      `update conversations
          set status = 'human_active',
              takeover = true,
              resolved_by = '',
              human_assigned_to = $3,
              assigned_staff_member_id = $4,
              human_assigned_at = now(),
              human_accepted_at = now(),
              owner_last_read_at = now(),
              updated_at = now()
        where id = $1 and user_id = $2 and status = 'human_requested'
          and (assigned_staff_member_id is null or assigned_staff_member_id = $4)
        returning *`,
      [owned.id, req.tenantOwnerId, req.user.id, req.staff?.id || null]
    );

    if (!row) {
      const current = await one(
        `select c.status, c.human_assigned_to, c.assigned_staff_member_id, u.full_name
           from conversations c
           left join users u on u.id = c.human_assigned_to
          where c.id = $1 and c.user_id = $2`,
        [owned.id, req.tenantOwnerId]
      );
      if (!current) return res.status(404).json({ error: "Support request not found." });
      if (current.status === "human_active") {
        return res.status(409).json({
          error: current.full_name
            ? `This request was already accepted by ${current.full_name === req.user.full_name ? "you in another tab" : current.full_name}.`
            : "This request was already accepted by another operator.",
          code: "ALREADY_ACCEPTED",
        });
      }
      return res.status(409).json({
        error:
          current.status === "resolved"
            ? "This conversation is resolved. Reopen it before accepting the request."
            : "This request is no longer waiting for a human.",
        code: "NOT_WAITING",
      });
    }

    /* The visitor sees this immediately (SSE, or the next poll): the wait is
       over and the conversation is with a person. */
    await addSystemMessageOnce(row.id, "A team member has joined the conversation. How can we help you?");
    broadcastStatus(row);
    await recordStaffActivity({
      ownerId: req.tenantOwnerId,
      staffId: req.staff?.id || null,
      actorId: req.user.id,
      conversationId: row.id,
      action: "conversation.accept",
      meta: { via: req.staff ? "staff" : "owner" },
    });

    res.json({
      conversation: summaryShape(row),
      message: "You accepted the request. The visitor has been told you joined.",
      serverNow: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
});

/* Take over: the AI stops for this conversation and this operator is recorded
   as the person handling it. */
router.post("/conversations/:id/takeover", async (req, res, next) => {
  try {
    const conversation = await findOwnedConversation(req.tenantOwnerId, req.params.id);
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });
    if (normalizeStatus(conversation.status) === STATUS.RESOLVED) {
      return res.status(409).json({ error: "This conversation is resolved. Reopen it before taking over." });
    }
    if (req.staff && !req.staffPermissions.canViewAllQueue &&
        conversation.assigned_staff_member_id && conversation.assigned_staff_member_id !== req.staff.id) {
      return permissionDenied(res, "This conversation is already handled by another representative.");
    }

    const row = await one(
      `update conversations
          set status = 'human_active',
              takeover = true,
              resolved_by = '',
              human_assigned_to = $3,
              assigned_staff_member_id = $4,
              human_assigned_at = now(),
              human_accepted_at = coalesce(human_accepted_at, now()),
              owner_last_read_at = now(),
              updated_at = now()
        where id = $1 and user_id = $2
        returning *`,
      [conversation.id, req.tenantOwnerId, req.user.id, req.staff?.id || null]
    );

    /* Taking over twice (or a second tab doing it) still leaves one notice. */
    await addSystemMessageOnce(
      conversation.id,
      "A team member has joined the conversation. How can we help you?"
    );
    broadcastStatus(row);
    await recordStaffActivity({
      ownerId: req.tenantOwnerId,
      staffId: req.staff?.id || null,
      actorId: req.user.id,
      conversationId: row.id,
      action: "conversation.takeover",
    });

    res.json({
      conversation: summaryShape(row),
      message: "You have taken over this conversation. Your replies appear to the visitor.",
    });
  } catch (error) {
    next(error);
  }
});

/* Assignment: the owner, or a representative allowed to assign work, moves a
   conversation to an active staff member. Conditional assignment of the same
   conversation cannot leave two owners. */
router.post("/conversations/:id/assign", async (req, res, next) => {
  try {
    if (!req.staffPermissions.canAssign) {
      return permissionDenied(res, "Only the business owner or a manager can assign conversations.");
    }
    const body = z.object({ staffId: z.string().uuid().nullable().optional() }).parse(req.body || {});
    const conversation = await findOwnedConversation(req.tenantOwnerId, req.params.id);
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });
    if (normalizeStatus(conversation.status) === STATUS.RESOLVED) {
      return res.status(409).json({ error: "This conversation is resolved. Reopen it before assigning it." });
    }

    if (!body.staffId) {
      const released = await one(
        `update conversations
            set status = 'human_requested', takeover = true,
                human_assigned_to = null, assigned_staff_member_id = null,
                human_requested_at = coalesce(human_requested_at, now()),
                human_expired_at = null,
                human_expires_at = now() + make_interval(mins => coalesce(human_wait_minutes, 5)),
                updated_at = now()
          where id = $1 and user_id = $2 returning *`,
        [conversation.id, req.tenantOwnerId]
      );
      await addSystemMessageOnce(conversation.id, "A team member is reconnecting with you.");
      broadcastStatus(released);
      /* No representative is assigned any more, so the owner has to know the
         customer is waiting again. One notification per release. */
      await createNotification({
        userId: req.tenantOwnerId,
        kind: "human_request",
        level: "warning",
        title: "A customer is waiting in the support queue",
        body: `${conversation.visitor_name || "A website visitor"} is waiting for a person again — no representative is assigned.`,
        link: `/dashboard?tab=live&conversation=${released.id}`,
        conversationId: released.id,
        dedupeKey: `queue-returned:${released.id}:${new Date(released.updated_at).toISOString().slice(0, 19)}`,
        pushBody: "A customer is waiting for a person in the support queue.",
        tag: `sbd-queue-returned-${released.id}`,
        forcePush: true,
      }).catch(() => {});
      return res.json({ conversation: summaryShape(released), message: "Conversation returned to the waiting queue." });
    }

    const target = await one(
      `select * from staff_members where id = $1 and owner_id = $2 and status = 'active'`,
      [body.staffId, req.tenantOwnerId]
    );
    if (!target?.user_id) return res.status(400).json({ error: "Choose an active staff member of this business." });

    const row = await one(
      `update conversations
          set status = 'human_active', takeover = true, resolved_by = '',
              human_assigned_to = $3, assigned_staff_member_id = $4,
              human_assigned_at = now(), human_accepted_at = coalesce(human_accepted_at, now()),
              updated_at = now()
        where id = $1 and user_id = $2
        returning *`,
      [conversation.id, req.tenantOwnerId, target.user_id, target.id]
    );
    await addSystemMessageOnce(conversation.id, "A team member has joined the conversation. How can we help you?");
    broadcastStatus(row);
    await recordStaffActivity({
      ownerId: req.tenantOwnerId,
      staffId: target.id,
      actorId: req.user.id,
      conversationId: row.id,
      action: "conversation.assigned",
      meta: { assignedTo: target.email },
    });
    await createNotification({
      userId: target.user_id,
      kind: "staff_assignment",
      level: "info",
      title: "A conversation was assigned to you",
      body: `${conversation.visitor_name || "A website visitor"} is waiting for you in a conversation the owner assigned to you.`,
      link: `/dashboard?tab=live&conversation=${row.id}`,
      conversationId: row.id,
      /* The assignment instant is part of the key, so assigning the same
         conversation to the same representative again does not repeat the
         alert, while a genuine reassignment does. */
      dedupeKey: `staff-assigned:${row.id}:${target.id}:${new Date(row.human_assigned_at).toISOString().slice(0, 19)}`,
      forcePush: true,
      tag: `sbd-staff-assigned-${row.id}`,
    }).catch(() => {});

    res.json({
      conversation: summaryShape(row),
      message: `Conversation assigned to ${target.full_name || target.email}.`,
    });
  } catch (error) {
    if (error?.name === "ZodError") return res.status(400).json({ error: error.issues[0]?.message || "Check the details." });
    next(error);
  }
});

/* Return control to the assistant. The whole transcript stays, and the next
   visitor message is answered by the AI exactly once. */
router.post("/conversations/:id/return", async (req, res, next) => {
  try {
    const conversation = await findOwnedConversation(req.tenantOwnerId, req.params.id);
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });
    if (normalizeStatus(conversation.status) === STATUS.RESOLVED) {
      return res.status(409).json({ error: "This conversation is resolved. Reopen it before returning it to the assistant." });
    }
    if (req.staff && !req.staffPermissions.canAssign && conversation.assigned_staff_member_id && conversation.assigned_staff_member_id !== req.staff.id) {
      return permissionDenied(res, "Only the assigned representative, a manager or the owner can hand this chat back to the AI.");
    }

    const row = await one(
      `update conversations
          set status = 'ai_active',
              takeover = false,
              resolved_by = '',
              human_assigned_to = null,
              assigned_staff_member_id = null,
              human_assigned_at = null,
              human_requested_at = null,
              human_wait_minutes = null,
              human_expires_at = null,
              human_expired_at = null,
              human_accepted_at = null,
              updated_at = now()
        where id = $1 and user_id = $2
        returning *`,
      [conversation.id, req.tenantOwnerId]
    );

    await addSystemMessage(conversation.id, "The AI assistant is back and can help from here.");
    broadcastStatus(row);
    await recordStaffActivity({
      ownerId: req.tenantOwnerId,
      staffId: req.staff?.id || null,
      actorId: req.user.id,
      conversationId: row.id,
      action: "conversation.returned_to_ai",
    });

    res.json({
      conversation: summaryShape(row),
      message: "The AI assistant is handling this conversation again.",
    });
  } catch (error) {
    next(error);
  }
});

router.post("/conversations/:id/resolve", async (req, res, next) => {
  try {
    if (!req.staffPermissions.canResolve) {
      return permissionDenied(res, "Your support permissions do not allow resolving conversations.");
    }
    const conversation = await findOwnedConversation(req.tenantOwnerId, req.params.id);
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });

    const row = await one(
      `update conversations
          set status = 'resolved',
              takeover = false,
              human_assigned_to = null,
              resolved_at = now(),
              resolved_by = $3,
              owner_last_read_at = now(),
              updated_at = now()
        where id = $1 and user_id = $2
        returning *`,
      [conversation.id, req.tenantOwnerId, req.staff ? "staff" : "owner"]
    );
    /* The visitor's widget shows the same final status, exactly once. */
    await addSystemMessageOnce(conversation.id, "This conversation has been resolved.");
    broadcastStatus(row);
    await recordStaffActivity({
      ownerId: req.tenantOwnerId,
      staffId: req.staff?.id || null,
      actorId: req.user.id,
      conversationId: row.id,
      action: "conversation.resolved",
    });
    res.json({ conversation: summaryShape(row), message: "Conversation marked as resolved." });
  } catch (error) {
    next(error);
  }
});

router.post("/conversations/:id/reopen", async (req, res, next) => {
  try {
    if (!req.staffPermissions.canResolve) {
      return permissionDenied(res, "Your support permissions do not allow reopening conversations.");
    }
    const conversation = await findOwnedConversation(req.tenantOwnerId, req.params.id);
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });

    const row = await one(
      `update conversations
          set status = 'ai_active', resolved_at = null, resolved_by = '', takeover = false, updated_at = now()
        where id = $1 and user_id = $2
        returning *`,
      [conversation.id, req.tenantOwnerId]
    );
    broadcastStatus(row);
    res.json({ conversation: summaryShape(row), message: "Conversation reopened." });
  } catch (error) {
    next(error);
  }
});

/* A customer data deletion request, handled by the business owner (or a
   manager granted the permission). Scoped to one conversation of this
   business and never touching other conversations, payments or staff. */
router.post("/conversations/:id/erase", async (req, res, next) => {
  try {
    if (!req.staffPermissions.canEraseData) {
      return permissionDenied(res, "Only the business owner can erase customer data.");
    }
    const result = await eraseConversationData(req.tenantOwnerId, req.params.id);
    if (!result) return res.status(404).json({ error: "Conversation not found." });
    await recordStaffActivity({
      ownerId: req.tenantOwnerId,
      staffId: req.staff?.id || null,
      actorId: req.user.id,
      conversationId: result.id,
      action: "conversation.data_erased",
    });
    res.json({ ok: true, message: "The transcript and visitor contact details for this conversation were deleted." });
  } catch (error) {
    next(error);
  }
});

/* A human reply. It is stored as an assistant message with author 'team', so
   the AI never bills for it and the visitor's widget renders it as the team. */
router.post("/conversations/:id/messages", sendLimiter, async (req, res, next) => {
  try {
    const body = z
      .object({
        message: z.string().trim().min(1, "Type a reply first.").max(4000),
        clientId: z.string().trim().regex(/^[a-zA-Z0-9-]{4,80}$/).optional(),
      })
      .parse(req.body);

    const conversation = await findOwnedConversation(req.tenantOwnerId, req.params.id);
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });
    if (normalizeStatus(conversation.status) === STATUS.RESOLVED) {
      return res.status(409).json({ error: "This conversation is resolved. Reopen it to reply." });
    }
    if (req.staff && !req.staffPermissions.canViewAllQueue &&
        conversation.assigned_staff_member_id && conversation.assigned_staff_member_id !== req.staff.id) {
      return permissionDenied(res, "This conversation is handled by another representative.");
    }

    /* Replying implies taking the chat over, so AI and human can never answer
       the same message at the same time. */
    let current = conversation;
    if (normalizeStatus(current.status) !== STATUS.HUMAN) {
      current = await one(
        `update conversations
            set status = 'human_active', takeover = true, human_assigned_to = $3,
                assigned_staff_member_id = $4,
                human_assigned_at = coalesce(human_assigned_at, now()), updated_at = now()
          where id = $1 and user_id = $2
          returning *`,
        [conversation.id, req.tenantOwnerId, req.user.id, req.staff?.id || null]
      );
      broadcastStatus(current);
    }

    const clientId = body.clientId || `team-${req.user.id.slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let row = await one(
      "select * from messages where conversation_id = $1 and client_id = $2",
      [conversation.id, clientId]
    );
    let duplicate = Boolean(row);
    if (!row) {
      row = await one(
        `insert into messages (conversation_id, role, content, author, client_id, status)
         values ($1, 'assistant', $2, 'team', $3, 'done')
         on conflict (conversation_id, client_id) do nothing
         returning *`,
        [conversation.id, body.message, clientId]
      );
      if (!row) {
        row = await one("select * from messages where conversation_id = $1 and client_id = $2", [
          conversation.id,
          clientId,
        ]);
        duplicate = true;
      }
    }

    await query(
      `update conversations
          set last_message_at = now(), owner_last_read_at = now(), updated_at = now()
        where id = $1`,
      [conversation.id]
    );

    if (!duplicate) {
      broadcastMessage(current, row);
      await recordStaffActivity({
        ownerId: req.tenantOwnerId,
        staffId: req.staff?.id || null,
        actorId: req.user.id,
        conversationId: conversation.id,
        action: "conversation.reply",
      });
    }

    res.status(duplicate ? 200 : 201).json({
      message: shapeMessage(row),
      conversation: summaryShape(current),
      duplicate,
    });
  } catch (error) {
    next(error);
  }
});

router.post("/conversations/:id/read", async (req, res, next) => {
  try {
    const row = await one(
      `update conversations set owner_last_read_at = now()
        where id = $1 and user_id = $2 returning id`,
      [req.params.id, req.tenantOwnerId]
    );
    if (!row) return res.status(404).json({ error: "Conversation not found." });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

/* Server-sent events: one stream per signed-in account. EventSource sends the
   session cookie, and requireAuth has already resolved the account. */
router.get("/stream", (req, res) => {
  /* Every representative follows the business conversation stream, so a chat
     accepted in one tab updates the whole queue. Their own notifications are
     delivered on a separate per-account channel: an owner's alerts never reach
     a representative's stream. */
  subscribeBusinessAndUser(req, res, req.tenantOwnerId, req.user.id);
});

export default router;
