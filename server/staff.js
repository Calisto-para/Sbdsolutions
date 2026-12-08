import { query, one } from "./db.js";
import { env } from "./env.js";
import { activeOneOffTotals, currentPlan, customPlanDueTime } from "./plans.js";
import { randomToken, hashToken, hashPassword, checkPassword } from "./auth.js";
import { sendNotificationEmail } from "./mail.js";
import { createNotification } from "./notify.js";

/* Business support staff.
 *
 * A staff member is a real user account linked to exactly one business through
 * staff_members.owner_id. Nothing in the support inbox trusts a client-supplied
 * business id: the owner id always comes from this link on the server, so one
 * business can never read another's customers or conversations.
 */

export const STAFF_ROLES = ["manager", "agent"];

/* Permissions an owner can grant. Every one is re-checked on the server. */
export const PERMISSION_KEYS = [
  "canViewAllQueue",
  "canResolve",
  "canAssign",
  "canManageStaff",
  "canEraseData",
];

const ROLE_DEFAULTS = {
  manager: {
    canViewAllQueue: true,
    canResolve: true,
    canAssign: true,
    canManageStaff: true,
    canEraseData: false,
  },
  agent: {
    canViewAllQueue: false,
    canResolve: true,
    canAssign: false,
    canManageStaff: false,
    canEraseData: false,
  },
};

export const OWNER_PERMISSIONS = {
  canViewAllQueue: true,
  canResolve: true,
  canAssign: true,
  canManageStaff: true,
  canEraseData: true,
};

export function staffPermissions(staff) {
  const defaults = ROLE_DEFAULTS[staff?.role] || ROLE_DEFAULTS.agent;
  const stored = staff?.permissions && typeof staff.permissions === "object" ? staff.permissions : {};
  const merged = { ...defaults };
  for (const key of PERMISSION_KEYS) {
    if (typeof stored[key] === "boolean") merged[key] = stored[key];
  }
  /* Staff can never grant themselves owner-only powers. */
  merged.canManageStaff = Boolean(merged.canManageStaff && staff?.role === "manager");
  return merged;
}

export function sanitizePermissions(role, input = {}) {
  const base = ROLE_DEFAULTS[STAFF_ROLES.includes(role) ? role : "agent"];
  const next = { ...base };
  for (const key of PERMISSION_KEYS) {
    if (typeof input?.[key] === "boolean") next[key] = input[key];
  }
  next.canManageStaff = Boolean(next.canManageStaff && role === "manager");
  next.canEraseData = Boolean(next.canEraseData && role === "manager");
  return next;
}

const seatCount = async (ownerId) =>
  Number(
    (
      await one(
        `select count(*)::int as count from staff_members
          where owner_id = $1 and status in ('invited', 'active')`,
        [ownerId]
      )
    )?.count || 0
  );

/* Standard plans have a fixed seat allowance from plans.staff_limit. A custom
   plan uses its own allowance when set; Enterprise has no invented number and
   depends on an operator-assigned subscriptions.staff_allowance. */
export function staffLimitFor(plan, subscription) {
  if (!plan) return 0;
  if (plan.custom) {
    if (plan.staff_limit != null) return Math.max(0, Number(plan.staff_limit));
    const assigned = subscription?.staff_allowance;
    return assigned == null ? 0 : Math.max(0, Number(assigned));
  }
  return plan.staff_limit == null ? 0 : Math.max(0, Number(plan.staff_limit));
}

export async function staffSeatInfo(ownerId) {
  const { subscription, plan, customActive } = await currentPlan(ownerId);
  /* A lapsed or unpaid subscription has no seat allowance: staff features are
     part of a paid plan. Existing staff records are still listed and kept. */
  const paid =
    (subscription.status === "active" || subscription.status === "canceled") &&
    new Date(subscription.current_period_end) > new Date();
  /* Active one-off engagements add their agreed support seats to the plan. */
  const extras = paid ? await activeOneOffTotals(ownerId) : { agents: 0, staff: 0, count: 0 };
  const limit = paid ? staffLimitFor(plan, subscription) + extras.staff : 0;
  const used = await seatCount(ownerId);
  return {
    used,
    limit,
    remaining: Math.max(0, limit - used),
    canInvite: used < limit,
    planId: plan?.id || subscription.plan_id || "",
    planName: plan?.name || "",
    active: paid,
    custom: Boolean(plan?.custom),
    customActive: Boolean(customActive),
    allowancePending: Boolean(plan?.custom && plan.staff_limit == null && subscription?.staff_allowance == null),
    /* Existing staff are never deleted when a plan shrinks. */
    overLimit: used > limit,
  };
}

export const shapeStaff = (row) => ({
  id: row.id,
  email: row.email,
  fullName: row.full_name || "",
  role: row.role,
  status: row.status,
  permissions: staffPermissions(row),
  invitedAt: row.invited_at,
  acceptedAt: row.accepted_at,
  deactivatedAt: row.deactivated_at,
  inviteExpiresAt: row.invite_expires_at,
  invitePending: row.status === "invited",
  userId: row.user_id || null,
});

export async function listStaff(ownerId) {
  const rows = await query(
    `select * from staff_members where owner_id = $1
      order by case status when 'active' then 0 when 'invited' then 1 else 2 end,
               lower(email) asc`,
    [ownerId]
  );
  return rows.map(shapeStaff);
}

export async function findStaffForUser(userId) {
  return one(
    `select s.*, u.full_name as owner_name, u.business_name as owner_business_name,
            b.name as business_name
       from staff_members s
       join users u on u.id = s.owner_id
       left join businesses b on b.user_id = s.owner_id
      where s.user_id = $1`,
    [userId]
  );
}

export async function recordStaffActivity({ ownerId, staffId = null, actorId = null, conversationId = null, action, meta = {} }) {
  try {
    await query(
      `insert into staff_activity (owner_id, staff_id, actor_id, conversation_id, action, meta)
       values ($1, $2, $3, $4, $5, $6)`,
      [ownerId, staffId, actorId, conversationId, String(action).slice(0, 60), JSON.stringify(meta || {})]
    );
  } catch (error) {
    console.error(`[staff] activity log failed: ${error.message}`);
  }
}

const INVITE_HOURS = 72;

async function sendInviteEmail({ row, owner, businessName, token }) {
  const link = `${String(env.appUrl || "").replace(/\/$/, "")}/accept-invite?token=${token}`;
  return sendNotificationEmail(
    {
      title: `You have been invited to support ${businessName || owner.full_name}`,
      text: [
        `${owner.full_name} invited you to join the support team for ${businessName || "their business"} on SBD Solutions as a ${row.role}.`,
        "",
        "Open this link to create your own password and start handling customer conversations:",
        link,
        "",
        `This invitation expires in ${INVITE_HOURS} hours.`,
      ].join("\n"),
      link,
      businessName: businessName || "",
    },
    row.email
  );
}

export async function inviteStaff(ownerId, input) {
  const seats = await staffSeatInfo(ownerId);
  const owner = await one("select id, email, full_name from users where id = $1", [ownerId]);
  const business = await one("select name from businesses where user_id = $1", [ownerId]);
  const email = String(input.email || "").trim().toLowerCase();
  const role = STAFF_ROLES.includes(input.role) ? input.role : "agent";

  if (email === String(owner?.email || "").toLowerCase()) {
    const error = new Error("That is the business owner's own email. Invite a different person.");
    error.status = 400;
    throw error;
  }

  const existing = await one(
    "select * from staff_members where owner_id = $1 and lower(email) = $2",
    [ownerId, email]
  );
  /* Re-inviting a removed (inactive) seat reuses the record, so their past
     assignment history stays attached. A brand-new seat needs availability. */
  if (!existing && !seats.canInvite) {
    const error = new Error(
      seats.limit === 0
        ? seats.custom
          ? "Your Enterprise support-staff allowance has not been set yet. Contact SBD Solutions support so we can configure it."
          : "Your plan does not include support staff accounts."
        : `Your ${seats.planName} plan includes ${seats.limit} support staff account${seats.limit === 1 ? "" : "s"} and ${seats.used} are already invited or active. Remove a staff member or upgrade your plan to invite more. Existing staff records are kept.`
    );
    error.status = 403;
    error.code = "STAFF_LIMIT";
    throw error;
  }
  if (existing && existing.status === "active") {
    const error = new Error("This person is already an active staff member.");
    error.status = 409;
    throw error;
  }
  if (existing && existing.status === "inactive" && (await seatCount(ownerId)) >= seats.limit) {
    const error = new Error(
      `Your plan allows ${seats.limit} support staff and the seats are full. Remove another staff member or upgrade your plan first.`
    );
    error.status = 403;
    error.code = "STAFF_LIMIT";
    throw error;
  }

  const token = randomToken();
  const permissions = sanitizePermissions(role, input.permissions);
  const row = existing
    ? await one(
        `update staff_members
            set email = $2, full_name = $3, role = $4, permissions = $5,
                status = 'invited', invite_token_hash = $6,
                invite_expires_at = now() + ($7 || ' hours')::interval,
                deactivated_at = null, updated_at = now()
          where id = $1 returning *`,
        [existing.id, email, String(input.fullName || existing.full_name || "").trim().slice(0, 120), role, JSON.stringify(permissions), hashToken(token), INVITE_HOURS]
      )
    : await one(
        `insert into staff_members (owner_id, email, full_name, role, permissions, invite_token_hash, invite_expires_at)
         values ($1, $2, $3, $4, $5, $6, now() + ($7 || ' hours')::interval)
         returning *`,
        [ownerId, email, String(input.fullName || "").trim().slice(0, 120), role, JSON.stringify(permissions), hashToken(token), INVITE_HOURS]
      );

  let delivered = false;
  try {
    const result = await sendInviteEmail({
      row,
      owner,
      businessName: business?.name || owner?.full_name || "",
      token,
    });
    delivered = Boolean(result?.delivered);
  } catch (error) {
    console.error(`[staff] invite email failed: ${error.message}`);
  }

  await recordStaffActivity({
    ownerId,
    staffId: row.id,
    actorId: ownerId,
    action: existing ? "staff.reinvited" : "staff.invited",
    meta: { email, role },
  });

  return {
    staff: shapeStaff(row),
    emailDelivered: delivered,
    /* Shown only when email delivery is unavailable, so an owner can still
       pass the link on; production sends it by email. */
    previewUrl: delivered ? undefined : `/accept-invite?token=${token}`,
  };
}

export async function resendInvite(ownerId, staffId) {
  const row = await one("select * from staff_members where id = $1 and owner_id = $2", [staffId, ownerId]);
  if (!row) return null;
  return inviteStaff(ownerId, {
    email: row.email,
    fullName: row.full_name,
    role: row.role,
    permissions: row.permissions,
  });
}

/* Public invitation details: enough for the accept screen, nothing sensitive. */
export async function publicInvitation(token) {
  if (!token) return null;
  const row = await one(
    `select s.*, b.name as business_name, u.full_name as owner_name,
            u.business_name as owner_business_name
       from staff_members s
       join users u on u.id = s.owner_id
       left join businesses b on b.user_id = s.owner_id
      where s.invite_token_hash = $1 and s.status = 'invited'
        and s.invite_expires_at > now()`,
    [hashToken(token)]
  );
  if (!row) return null;
  return {
    email: row.email,
    fullName: row.full_name,
    role: row.role,
    businessName: row.business_name || row.owner_business_name || row.owner_name || "the business",
    expiresAt: row.invite_expires_at,
    hasAccount: Boolean(await one("select id from users where lower(email) = $1 and email_verified_at is not null", [row.email])),
  };
}

/* Accept an invitation: create the staff member's own account (or securely
   link an existing personal account) and activate the seat. */
export async function acceptInvitation(token, { password, fullName = "" }) {
  const invite = await one(
    `select s.*, u.full_name as owner_name
       from staff_members s join users u on u.id = s.owner_id
      where s.invite_token_hash = $1 and s.status = 'invited'
        and s.invite_expires_at > now()`,
    [hashToken(token)]
  );
  if (!invite) {
    const error = new Error("This invitation is invalid or has expired. Ask the business owner to send a new one.");
    error.status = 400;
    error.code = "INVITE_INVALID";
    throw error;
  }

  const existingUser = await one("select * from users where lower(email) = $1", [invite.email]);
  let user;

  if (existingUser) {
    if (existingUser.role === "admin") {
      const error = new Error("This address belongs to an SBD Solutions operator account and cannot be used for a support seat.");
      error.status = 409;
      throw error;
    }
    if (!(await checkPassword(password, existingUser.password_hash))) {
      const error = new Error("An account already exists for this email. Enter that account's password to link it, or use the password reset link first.");
      error.status = 401;
      error.code = "LINK_PASSWORD_REQUIRED";
      throw error;
    }
    const owned = await one("select count(*)::int as count from assistants where user_id = $1", [existingUser.id]);
    if (Number(owned?.count || 0) > 0) {
      const error = new Error("That email already belongs to a business account with its own AI assistants. Invite a different address for this support seat.");
      error.status = 409;
      throw error;
    }
    const otherSeat = await one("select id from staff_members where user_id = $1 and id <> $2", [existingUser.id, invite.id]);
    if (otherSeat) {
      const error = new Error("This account is already a support representative for another business.");
      error.status = 409;
      throw error;
    }
    user = await one(
      `update users set role = 'staff', email_verified_at = coalesce(email_verified_at, now()),
              full_name = coalesce(nullif($2, ''), full_name), updated_at = now()
        where id = $1 returning *`,
      [existingUser.id, String(fullName || "").trim().slice(0, 120)]
    );
  } else {
    user = await one(
      `insert into users (full_name, email, password_hash, role, email_verified_at)
       values ($1, $2, $3, 'staff', now()) returning *`,
      [String(fullName || invite.full_name || invite.email.split("@")[0]).trim().slice(0, 120), invite.email, await hashPassword(password)]
    );
  }

  const row = await one(
    `update staff_members
        set user_id = $2, status = 'active', accepted_at = now(),
            invite_token_hash = null, invite_expires_at = null,
            full_name = coalesce(nullif(full_name, ''), $3), updated_at = now()
      where id = $1 and status = 'invited'
      returning *`,
    [invite.id, user.id, String(fullName || "").trim().slice(0, 120)]
  );
  if (!row) {
    const error = new Error("This invitation has already been used. Ask the business owner for a new one.");
    error.status = 409;
    throw error;
  }

  await recordStaffActivity({
    ownerId: invite.owner_id,
    staffId: row.id,
    actorId: user.id,
    action: "staff.accepted",
    meta: { email: row.email, role: row.role },
  });

  await createNotification({
    userId: invite.owner_id,
    kind: "staff",
    level: "info",
    title: `${row.full_name || row.email} joined your support team`,
    body: "They can now sign in with their own account and handle customer conversations.",
    link: "/dashboard?tab=team",
    dedupeKey: `staff-accepted:${row.id}`,
  }).catch(() => {});

  return { user, staff: row };
}

export async function deactivateStaff(ownerId, staffId, removedBy) {
  const row = await one("select * from staff_members where id = $1 and owner_id = $2", [staffId, ownerId]);
  if (!row) return null;

  const updated = await one(
    `update staff_members
        set status = 'inactive', deactivated_at = now(),
            invite_token_hash = null, invite_expires_at = null, updated_at = now()
      where id = $1 returning *`,
    [staffId]
  );

  /* Their active conversations go back to the waiting queue, never silently
     dropped, so the owner can reassign them. */
  const released = await query(
    `update conversations
        set status = 'human_requested', takeover = true,
            human_assigned_to = null, assigned_staff_member_id = null,
            human_requested_at = coalesce(human_requested_at, now()),
            human_expired_at = null,
            human_expires_at = now() + make_interval(mins => coalesce(human_wait_minutes, 5)),
            updated_at = now()
      where user_id = $1 and assigned_staff_member_id = $2
        and status = 'human_active'
      returning id`,
    [ownerId, staffId]
  ).catch(() => []);
  for (const conversation of released) {
    await query(
      `insert into messages (conversation_id, role, content, author, status)
       values ($1, 'assistant', $2, 'system', 'done')`,
      [conversation.id, "Your previous representative is no longer available. The team is reconnecting you."]
    );
    /* The representative is gone, so the owner is now the only person who can
       pick this customer up. One alert per released conversation. */
    await createNotification({
      userId: ownerId,
      kind: "human_request",
      level: "warning",
      title: "A customer is back in the waiting queue",
      body: `${row.full_name || row.email} was deactivated — a conversation they were handling is waiting for a person.`,
      link: `/dashboard?tab=live&conversation=${conversation.id}`,
      conversationId: conversation.id,
      dedupeKey: `staff-released:${conversation.id}:${staffId}`,
      pushBody: "A customer is waiting after a representative was deactivated.",
      tag: `sbd-staff-released-${conversation.id}`,
      forcePush: true,
    }).catch(() => {});
  }

  await query(
    `update users set role = 'client', updated_at = now() where id = $1 and role = 'staff'`,
    [row.user_id || "00000000-0000-0000-0000-000000000000"]
  );

  await recordStaffActivity({
    ownerId,
    staffId,
    actorId: removedBy,
    action: "staff.deactivated",
    meta: { email: row.email, releasedConversations: released.length },
  });

  return { staff: shapeStaff(updated), releasedConversations: released.length, removedBy };
}

/* Middleware for the support inbox: resolves the business this request may act
   on. An owner acts on their own business; a staff member on the business that
   invited them. The business id is never read from the request. */
export async function resolveSupportActor(req, res, next) {
  try {
    if (req.user.role !== "staff") {
      req.tenantOwnerId = req.user.id;
      req.staff = null;
      req.staffPermissions = { ...OWNER_PERMISSIONS };
      return next();
    }
    const staff = await one("select * from staff_members where user_id = $1", [req.user.id]);
    if (!staff || staff.status !== "active") {
      return res.status(403).json({
        error: "Your support seat is not active. Ask the business owner to re-enable it.",
        code: "STAFF_INACTIVE",
      });
    }
    /* A support seat is part of the business's paid plan. When that plan has
       ended — by its due time or an operator expiry — the seat pauses instead
       of continuing to work. Nothing is deleted or deactivated, so renewing
       the plan brings every seat back exactly as it was. */
    const owner = await one(
      "select status, current_period_end from subscriptions where user_id = $1",
      [staff.owner_id]
    );
    /* A custom plan is judged by its agreement too: once the agreement has
       ended, its seats pause even if the subscription row still holds an
       open period. */
    const ownerDue = await customPlanDueTime(staff.owner_id);
    const ownerAgreementEnded = Boolean(ownerDue && ownerDue.getTime() <= new Date());
    const ownerPlanActive =
      Boolean(owner) &&
      (owner.status === "active" || owner.status === "canceled") &&
      new Date(owner.current_period_end) > new Date() &&
      !ownerAgreementEnded;
    if (!ownerPlanActive) {
      return res.status(403).json({
        error:
          "The business's plan has ended, so support seats are paused. Ask the business owner to renew the plan to continue.",
        code: "STAFF_PLAN_ENDED",
      });
    }
    req.tenantOwnerId = staff.owner_id;
    req.staff = staff;
    req.staffPermissions = staffPermissions(staff);
    next();
  } catch (error) {
    next(error);
  }
}

export function permissionDenied(res, message = "Your support permissions do not allow this action.") {
  return res.status(403).json({ error: message, code: "STAFF_PERMISSION" });
}
