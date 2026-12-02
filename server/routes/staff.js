import express from "express";
import { z } from "zod";
import { query, one } from "../db.js";
import { requireAuth, denyStaff, setSessionCookie, publicUser } from "../auth.js";
import {
  PERMISSION_KEYS,
  STAFF_ROLES,
  acceptInvitation,
  deactivateStaff,
  findStaffForUser,
  inviteStaff,
  listStaff,
  publicInvitation,
  recordStaffActivity,
  resendInvite,
  sanitizePermissions,
  shapeStaff,
  staffPermissions,
  staffSeatInfo,
} from "../staff.js";
import { logAudit } from "../audit.js";

/* Business support staff routes.
 *
 * The invitation endpoints are public (they carry a single-use token). Every
 * other route resolves the business from the signed-in account: an owner uses
 * their own id, a staff member is refused here entirely.
 */

const router = express.Router();

const password = z
  .string()
  .min(8, "Use at least 8 characters.")
  .max(200)
  .refine((value) => /[A-Za-z]/.test(value) && /[0-9]/.test(value), {
    message: "Include at least one letter and one number.",
  });

/* ---------- Public invitation acceptance ---------- */

router.get("/invite/:token", async (req, res, next) => {
  try {
    const invite = await publicInvitation(req.params.token);
    if (!invite) {
      return res.status(404).json({
        error: "This invitation is invalid or has expired. Ask the business owner to send a new one.",
        code: "INVITE_INVALID",
      });
    }
    res.json({ invite });
  } catch (error) {
    next(error);
  }
});

router.post("/invite/:token/accept", async (req, res, next) => {
  try {
    const body = z
      .object({
        password,
        fullName: z.string().trim().max(120).optional().default(""),
      })
      .parse(req.body || {});
    const result = await acceptInvitation(req.params.token, body);
    setSessionCookie(res, result.user.id);
    res.status(201).json({
      ok: true,
      message: "Your support account is ready. You are signed in.",
      user: publicUser(result.user),
      staff: shapeStaff(result.staff),
    });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: error.issues[0]?.message || "Check the details.", fieldErrors: { password: error.issues[0]?.message } });
    }
    if (error?.status) return res.status(error.status).json({ error: error.message, code: error.code || "" });
    next(error);
  }
});

/* ---------- Staff's own context (owner or staff) ---------- */

router.get("/me", requireAuth, async (req, res, next) => {
  try {
    /* Always check for a staff record first. A user who accepted an invitation
       but is no longer active (or whose user role was downgraded) sees a clear
       inactive message rather than an owner dashboard with the wrong business. */
    const existingStaff = await findStaffForUser(req.user.id);
    if (existingStaff && existingStaff.status !== "active") {
      return res.status(403).json({
        error: "Your support seat is not active. Ask the business owner to re-enable it.",
        code: "STAFF_INACTIVE",
      });
    }
    if (existingStaff && existingStaff.status === "active") {
      return res.json({
        role: "staff",
        businessName: existingStaff.business_name || existingStaff.owner_business_name || existingStaff.owner_name || "Your business",
        ownerName: existingStaff.owner_name,
        permissions: staffPermissions(existingStaff),
        staff: shapeStaff(existingStaff),
      });
    }
    const [seats, staff] = await Promise.all([staffSeatInfo(req.user.id), listStaff(req.user.id)]);
    res.json({
      role: "owner",
      seats,
      permissions: Object.fromEntries(PERMISSION_KEYS.map((key) => [key, true])),
      staff,
    });
  } catch (error) {
    next(error);
  }
});

/* ---------- Staff personal dashboard ---------- */

/* A representative's own activity overview. Everything is resolved from the
   signed-in staff record, so this endpoint can never report another seat's or
   another business's work. Owners have their own dashboard and are refused. */
router.get("/me/overview", requireAuth, async (req, res, next) => {
  try {
    if (req.user.role !== "staff") {
      return res.status(403).json({
        error: "This overview is for support staff. Open the business dashboard instead.",
        code: "NOT_STAFF",
      });
    }
    const staff = await findStaffForUser(req.user.id);
    if (!staff || staff.status !== "active") {
      return res.status(403).json({
        error: "Your support seat is not active. Ask the business owner to re-enable it.",
        code: "STAFF_INACTIVE",
      });
    }

    const ownerId = staff.owner_id;
    const [counts, activity, assigned] = await Promise.all([
      one(
        `select
           (select count(*)::int from conversations
             where user_id = $1 and assigned_staff_member_id = $2 and status = 'human_active') as active_assigned,
           (select count(*)::int from conversations
             where user_id = $1 and assigned_staff_member_id = $2 and status = 'resolved') as resolved_total,
           (select count(*)::int from messages m
              join conversations c on c.id = m.conversation_id
             where c.user_id = $1 and c.assigned_staff_member_id = $2 and m.author = 'team'
               and m.created_at > now() - interval '7 days') as replies_7d,
           (select count(*)::int from conversations
             where user_id = $1 and status = 'human_requested' and human_expired_at is null) as waiting,
           (select count(*)::int from notifications n
             where n.user_id = $3 and n.read_at is null
               and (n.conversation_id is null or n.conversation_id in (
                 select id from conversations where user_id = $1))) as unread`,
        [ownerId, staff.id, req.user.id]
      ),
      query(
        `select a.id, a.action, a.conversation_id, a.meta, a.created_at
           from staff_activity a
          where a.owner_id = $1 and a.staff_id = $2
          order by a.created_at desc limit 20`,
        [ownerId, staff.id]
      ),
      query(
        `select c.id, c.title, c.status, c.channel,
                c.visitor_name, c.visitor_email,
                (select m.content from messages m where m.conversation_id = c.id
                  order by m.created_at desc limit 1) as last_message,
                coalesce(c.last_message_at, c.updated_at) as last_activity_at
           from conversations c
          where c.user_id = $1 and c.assigned_staff_member_id = $2 and c.status <> 'resolved'
          order by coalesce(c.last_message_at, c.updated_at) desc
          limit 5`,
        [ownerId, staff.id]
      ),
    ]);

    res.json({
      profile: {
        id: staff.id,
        fullName: staff.full_name || req.user.full_name || "",
        email: staff.email || req.user.email,
        phone: req.user.phone || "",
        country: req.user.country || "",
        role: staff.role,
        businessName:
          staff.business_name || staff.owner_business_name || staff.owner_name || "Your business",
        ownerName: staff.owner_name || "",
        permissions: staffPermissions(staff),
        acceptedAt: staff.accepted_at,
      },
      counts: {
        activeAssigned: Number(counts?.active_assigned || 0),
        resolvedTotal: Number(counts?.resolved_total || 0),
        replies7d: Number(counts?.replies_7d || 0),
        waiting: Number(counts?.waiting || 0),
        unread: Number(counts?.unread || 0),
      },
      activity: activity.map((row) => ({
        id: Number(row.id),
        action: row.action,
        conversationId: row.conversation_id || null,
        meta: row.meta || {},
        createdAt: row.created_at,
      })),
      assigned: assigned.map((row) => ({
        id: row.id,
        title: row.title,
        status: row.status,
        channel: row.channel,
        visitorName: row.visitor_name || "",
        visitorEmail: row.visitor_email || "",
        lastMessage: String(row.last_message || "").slice(0, 160),
        lastActivityAt: row.last_activity_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

/* Active seats that conversations can be assigned to. Available to the owner
   and to a manager with the assign permission, never to another business. */
router.get("/assignable", requireAuth, async (req, res, next) => {
  try {
    let ownerId = req.user.id;
    if (req.user.role === "staff") {
      const staff = await findStaffForUser(req.user.id);
      if (!staff || staff.status !== "active") {
        return res.status(403).json({ error: "Your support seat is not active.", code: "STAFF_INACTIVE" });
      }
      if (!staffPermissions(staff).canAssign) {
        return res.status(403).json({ error: "Your permissions do not allow assigning conversations.", code: "STAFF_PERMISSION" });
      }
      ownerId = staff.owner_id;
    }
    const rows = await query(
      "select * from staff_members where owner_id = $1 and status = 'active' order by lower(email)",
      [ownerId]
    );
    res.json({ staff: rows.map(shapeStaff) });
  } catch (error) {
    next(error);
  }
});

/* ---------- Owner-only management ---------- */

router.use(requireAuth, denyStaff);

router.get("/", async (req, res, next) => {
  try {
    const [seats, staff, activity] = await Promise.all([
      staffSeatInfo(req.user.id),
      listStaff(req.user.id),
      query(
        `select a.id, a.action, a.meta, a.created_at, a.conversation_id,
                s.full_name as staff_name, s.email as staff_email
           from staff_activity a
           left join staff_members s on s.id = a.staff_id
          where a.owner_id = $1
          order by a.created_at desc limit 50`,
        [req.user.id]
      ),
    ]);
    res.json({
      seats,
      staff,
      activity: activity.map((row) => ({
        id: Number(row.id),
        action: row.action,
        staffName: row.staff_name || "",
        staffEmail: row.staff_email || "",
        conversationId: row.conversation_id || null,
        meta: row.meta || {},
        createdAt: row.created_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.post("/invite", async (req, res, next) => {
  try {
    const body = z
      .object({
        email: z.string().trim().toLowerCase().email("Enter a valid email address.").max(254),
        fullName: z.string().trim().max(120).optional().default(""),
        role: z.enum(STAFF_ROLES).optional().default("agent"),
        permissions: z.record(z.string(), z.boolean()).optional().default({}),
      })
      .parse(req.body || {});
    const result = await inviteStaff(req.user.id, body);
    await logAudit({ actorId: req.user.id, action: "staff.invite", target: result.staff.id, meta: { email: body.email, role: body.role } });
    res.status(201).json({
      ...result,
      message: result.emailDelivered
        ? `Invitation sent to ${body.email}. The seat is reserved until it expires.`
        : `Invitation created for ${body.email}, but the email could not be sent. Copy the invitation link to them directly.`,
    });
  } catch (error) {
    if (error?.name === "ZodError") return res.status(400).json({ error: error.issues[0]?.message || "Check the details." });
    if (error?.status) return res.status(error.status).json({ error: error.message, code: error.code || "" });
    next(error);
  }
});

router.patch("/:id", async (req, res, next) => {
  try {
    const body = z
      .object({
        fullName: z.string().trim().max(120).optional(),
        role: z.enum(STAFF_ROLES).optional(),
        permissions: z.record(z.string(), z.boolean()).optional(),
        status: z.enum(["active", "inactive"]).optional(),
      })
      .parse(req.body || {});

    const existing = await one("select * from staff_members where id = $1 and owner_id = $2", [req.params.id, req.user.id]);
    if (!existing) return res.status(404).json({ error: "Staff member not found." });

    if (body.status === "active" && existing.status === "inactive") {
      const seats = await staffSeatInfo(req.user.id);
      if (seats.used >= seats.limit) {
        return res.status(403).json({
          error: `Your plan allows ${seats.limit} support staff and the seats are full. Remove another staff member or upgrade your plan first.`,
          code: "STAFF_LIMIT",
        });
      }
    }

    const role = body.role || existing.role;
    /* A role change starts from the new role's own permissions. Keeping the
       old row's permissions meant a Manager downgraded to Agent retained the
       whole-queue and assignment powers. An explicit permissions object still
       wins, because the owner may deliberately grant one extra capability. */
    const roleChanged = Boolean(body.role && body.role !== existing.role);
    const permissions = body.permissions
      ? sanitizePermissions(role, body.permissions)
      : sanitizePermissions(role, roleChanged ? {} : existing.permissions);

    const row = await one(
      `update staff_members
          set full_name = coalesce($3, full_name),
              role = $4, permissions = $5,
              status = coalesce($6, status),
              deactivated_at = case when $6 = 'inactive' then now() when $6 = 'active' then null else deactivated_at end,
              updated_at = now()
        where id = $1 and owner_id = $2
        returning *`,
      [req.params.id, req.user.id, body.fullName ?? null, role, JSON.stringify(permissions), body.status || null]
    );

    /* A staff account's sign-in role follows the seat status. */
    if (row.user_id) {
      if (body.status === "inactive") {
        await query("update users set role = 'client', updated_at = now() where id = $1", [row.user_id]);
      } else if (body.status === "active") {
        await query("update users set role = 'staff', updated_at = now() where id = $1", [row.user_id]);
      }
    }

    await recordStaffActivity({
      ownerId: req.user.id,
      staffId: row.id,
      actorId: req.user.id,
      action: "staff.updated",
      meta: { role, status: row.status, permissions },
    });

    res.json({ staff: shapeStaff(row), message: "Staff member updated." });
  } catch (error) {
    if (error?.name === "ZodError") return res.status(400).json({ error: error.issues[0]?.message || "Check the details." });
    next(error);
  }
});

router.post("/:id/resend", async (req, res, next) => {
  try {
    const result = await resendInvite(req.user.id, req.params.id);
    if (!result) return res.status(404).json({ error: "Staff member not found." });
    res.json({
      ...result,
      message: result.emailDelivered
        ? `A new invitation was sent to ${result.staff.email}.`
        : `A new invitation link was created, but the email could not be sent. Copy the link to ${result.staff.email} directly.`,
    });
  } catch (error) {
    if (error?.status) return res.status(error.status).json({ error: error.message, code: error.code || "" });
    next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const result = await deactivateStaff(req.user.id, req.params.id, req.user.id);
    if (!result) return res.status(404).json({ error: "Staff member not found." });
    await logAudit({ actorId: req.user.id, action: "staff.deactivate", target: req.params.id, meta: { released: result.releasedConversations } });
    res.json({
      ok: true,
      staff: result.staff,
      releasedConversations: result.releasedConversations,
      message:
        result.releasedConversations > 0
          ? `Staff member deactivated. ${result.releasedConversations} conversation${result.releasedConversations === 1 ? "" : "s"} returned to the waiting queue for reassignment.`
          : "Staff member deactivated. Their account can no longer sign in to the support inbox.",
    });
  } catch (error) {
    next(error);
  }
});

router.get("/performance", async (req, res, next) => {
  try {
    const rows = await query(
      `select s.id, s.full_name, s.email, s.role, s.status,
              (select count(*)::int from conversations c
                where c.assigned_staff_member_id = s.id and c.status = 'human_active') as active_now,
              (select count(*)::int from conversations c
                where c.assigned_staff_member_id = s.id and c.status = 'resolved') as resolved_total,
              (select count(*)::int from messages m
                 join conversations c on c.id = m.conversation_id
                where c.assigned_staff_member_id = s.id and m.author = 'team'
                  and m.created_at > now() - interval '30 days') as replies_30d,
              (select max(a.created_at) from staff_activity a
                where a.staff_id = s.id and a.action in ('conversation.reply', 'conversation.accept')) as last_active_at
         from staff_members s where s.owner_id = $1
        order by replies_30d desc, lower(s.email)`,
      [req.user.id]
    );
    res.json({
      performance: rows.map((row) => ({
        id: row.id,
        name: row.full_name || row.email,
        email: row.email,
        role: row.role,
        status: row.status,
        activeNow: Number(row.active_now || 0),
        resolvedTotal: Number(row.resolved_total || 0),
        replies30d: Number(row.replies_30d || 0),
        lastActiveAt: row.last_active_at || null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
