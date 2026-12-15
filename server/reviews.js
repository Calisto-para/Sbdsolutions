import crypto from "node:crypto";
import { query, one } from "./db.js";
import { env } from "./env.js";
import { hashToken, randomToken } from "./auth.js";
import { sendReviewInviteEmail } from "./mail.js";
import { notifyAdministrators } from "./notify.js";
import { findService } from "../shared/project-services.js";

/* Customer reviews.
 *
 * Who may review is decided from stored records, never from the interface:
 *   - a signed-in account with at least one verified paid payment, or
 *   - a project enquiry that is paid and marked complete, reached through an
 *     emailed, signed, single-use link.
 *
 * One review per customer is a database rule (unique indexes on user_id and
 * project_enquiry_id). A review is pending until an operator approves it, and
 * editing it sends it back to pending. The public shape never contains an email
 * address, phone number, surname or any other private detail.
 */

export const REVIEW_TEXT_MAX = 600;
export const REVIEW_INVITE_DAYS = 30;

const fail = (message, status = 400, code = "") =>
  Object.assign(new Error(message), { status, code });

export function firstNameOf(fullName) {
  return String(fullName || "").trim().split(/\s+/)[0].slice(0, 40) || "Customer";
}

export function monthLabel(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}

const isUniqueViolation = (error) =>
  error?.code === "23505" || /duplicate key|unique constraint/i.test(String(error?.message || ""));

/* The only review fields a visitor may ever see. */
export function publicReview(row) {
  return {
    id: row.id,
    firstName: firstNameOf(row.customer_name),
    serviceLabel: row.service_label || "SBD Solutions",
    stars: Number(row.stars),
    text: row.body,
    month: monthLabel(row.reviewed_at),
  };
}

/* The customer's own review, including its approval state. */
export function ownReview(row) {
  if (!row) return null;
  return {
    id: row.id,
    stars: Number(row.stars),
    text: row.body,
    serviceLabel: row.service_label || "",
    status: row.status,
    reviewedAt: row.reviewed_at,
    updatedAt: row.updated_at,
  };
}

function summary(rows) {
  const count = rows.length;
  const total = rows.reduce((sum, row) => sum + Number(row.stars || 0), 0);
  const average = count ? Math.round((total / count) * 10) / 10 : 0;
  return { count, average };
}

/* Approved reviews only. An empty list means the public sections stay hidden. */
export async function publicReviews(limit = 60) {
  const rows = await query(
    `select * from reviews
      where status = 'approved'
      order by reviewed_at desc, created_at desc
      limit $1`,
    [limit]
  );
  return { reviews: rows.map(publicReview), ...summary(rows) };
}

/* Is this account allowed to review, and which plan or service did it buy?
   Only a paid payment counts: an account that never paid is refused. */
export async function reviewerProfile(user) {
  if (!user?.id) return { eligible: false, reason: "Sign in to write a review." };
  const payment = await one(
    `select pay.kind, coalesce(p.name, '') as plan_name
       from payments pay
       left join plans p on p.id = coalesce(pay.target_plan_id, pay.plan_id)
      where pay.user_id = $1 and pay.status = 'paid'
      order by coalesce(pay.verified_at, pay.created_at) desc
      limit 1`,
    [user.id]
  );
  if (!payment) {
    return {
      eligible: false,
      reason:
        "Reviews are open to customers with a completed payment. Once your payment is verified you can write one here.",
    };
  }
  const serviceLabel = payment.plan_name
    ? `${payment.plan_name} plan`
    : payment.kind === "credits"
      ? "SBD AI credits"
      : "SBD Solutions service";
  return { eligible: true, serviceLabel };
}

export async function reviewForUser(userId) {
  return one("select * from reviews where user_id = $1", [userId]);
}

async function alertNewReview(row) {
  try {
    await notifyAdministrators({
      key: `review:${row.id}`,
      kind: "review",
      alertType: "review_submitted",
      title: "New customer review waiting for approval",
      body: `${firstNameOf(row.customer_name)} · ${row.service_label} · ${row.stars}/5 stars. Approve it in Reviews.`,
      link: "/admin?tab=reviews",
      emailSubject: "New customer review waiting for approval",
      emailText: `${firstNameOf(row.customer_name)} left a ${row.stars}/5 star review for ${row.service_label}.\n\nOpen the Reviews screen in the admin area to read it and approve or hide it.`,
      pushBody: "A new customer review is waiting for approval.",
      tag: `sbd-review-${row.id}`,
    });
  } catch (error) {
    /* A notification problem must never lose a review. */
    console.error(`[reviews] admin alert failed for ${row.id}: ${error.message}`);
  }
}

/* Create or edit the signed-in customer's own review. Either way it goes back
   to pending, so nothing reaches the site without the owner's approval. */
export async function saveCustomerReview(user, { stars, text }) {
  const profile = await reviewerProfile(user);
  if (!profile.eligible) throw fail(profile.reason, 403, "REVIEW_NOT_ELIGIBLE");

  const existing = await reviewForUser(user.id);
  let row;
  try {
    if (existing) {
      row = await one(
        `update reviews
            set stars = $2,
                body = $3,
                status = 'pending',
                approved_at = null,
                approved_by = null,
                updated_at = now()
          where id = $1
          returning *`,
        [existing.id, stars, text]
      );
    } else {
      row = await one(
        `insert into reviews (user_id, customer_name, customer_email, service_label, stars, body, status, source)
         values ($1, $2, $3, $4, $5, $6, 'pending', 'dashboard')
         returning *`,
        [
          user.id,
          user.full_name || "Customer",
          String(user.email || "").toLowerCase(),
          profile.serviceLabel,
          stars,
          text,
        ]
      );
    }
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw fail("You already have a review. Open it and edit it instead.", 409, "REVIEW_EXISTS");
    }
    throw error;
  }

  if (!existing) await alertNewReview(row);
  return { review: ownReview(row), created: !existing };
}

/* ---------- Emailed, signed, single-use project link ---------- */

function signInvite(value) {
  return crypto.createHmac("sha256", env.sessionSecret).update(value).digest("hex");
}

export function makeInviteToken() {
  const raw = randomToken();
  return { token: `${raw}.${signInvite(raw)}`, hash: hashToken(raw) };
}

/* A token is only accepted when its signature is correct.
   The stored hash is then what the database is asked for; an id alone is
   useless, so a guessed project or review id can never open the form. */
export function inviteHashFromToken(token) {
  const [raw, signature] = String(token || "").split(".");
  if (!raw || !signature) return "";
  const expected = signInvite(raw);
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return "";
  return hashToken(raw);
}

export function inviteLink(token) {
  return `${String(env.appUrl || "").replace(/\/$/, "")}/review/${token}`;
}

const serviceNameOf = (slug, stored) => findService(slug)?.name || stored || "Project";

async function loadInvite(token) {
  const hash = inviteHashFromToken(token);
  if (!hash) {
    throw fail("This review link is not valid. Ask SBD Solutions to send a new one.", 404, "INVITE_INVALID");
  }
  const row = await one(
    `select i.*, e.full_name, e.email, e.service, e.service as service_slug,
            e.payment_status, e.status as project_status
       from review_invites i
       join project_enquiries e on e.id = i.project_enquiry_id
      where i.token_hash = $1`,
    [hash]
  );
  if (!row) {
    throw fail("This review link is not valid. Ask SBD Solutions to send a new one.", 404, "INVITE_INVALID");
  }
  return row;
}

function inviteBlockReason(row) {
  if (row.used_at) return "This review link has already been used.";
  if (new Date(row.expires_at).getTime() <= Date.now()) return "This review link has expired.";
  if (row.payment_status !== "Paid" || row.project_status !== "Completed") {
    return "This review link is not open. The project is not marked paid and complete.";
  }
  return "";
}

/* What the link page may show before the customer writes anything. */
export async function inviteStatus(token) {
  const row = await loadInvite(token);
  const blocked = inviteBlockReason(row);
  const existing = await one(
    "select id from reviews where project_enquiry_id = $1",
    [row.project_enquiry_id]
  );
  return {
    ok: !blocked && !existing,
    used: Boolean(row.used_at),
    expired: new Date(row.expires_at).getTime() <= Date.now(),
    reviewed: Boolean(existing),
    firstName: firstNameOf(row.full_name),
    serviceLabel: serviceNameOf(row.service, row.service),
    expiresAt: row.expires_at,
    message:
      blocked ||
      (existing ? "You have already reviewed this project. Thank you." : ""),
  };
}

export async function submitInviteReview(token, { stars, text }) {
  const row = await loadInvite(token);
  const blocked = inviteBlockReason(row);
  if (blocked) throw fail(blocked, 410, "INVITE_CLOSED");

  const existing = await one(
    "select id from reviews where project_enquiry_id = $1",
    [row.project_enquiry_id]
  );
  if (existing) throw fail("You have already reviewed this project. Thank you.", 409, "REVIEW_EXISTS");

  /* Claim the token first: two quick clicks can never store two reviews. */
  const claimed = await one(
    `update review_invites
        set used_at = now()
      where id = $1 and used_at is null and expires_at > now()
      returning id`,
    [row.id]
  );
  if (!claimed) throw fail("This review link can only be used once.", 410, "INVITE_CLOSED");

  let review;
  try {
    review = await one(
      `insert into reviews
         (project_enquiry_id, customer_name, customer_email, service_label, stars, body, status, source)
       values ($1, $2, $3, $4, $5, $6, 'pending', 'email_link')
       returning *`,
      [
        row.project_enquiry_id,
        row.full_name,
        String(row.email || "").toLowerCase(),
        serviceNameOf(row.service, row.service),
        stars,
        text,
      ]
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw fail("You have already reviewed this project. Thank you.", 409, "REVIEW_EXISTS");
    }
    throw error;
  }

  await alertNewReview(review);
  return { ok: true, message: "Thank you. Your review was sent to SBD Solutions for approval." };
}

/* The operator's one button: send (or resend) the single-use review link for a
   paid, completed project. No account is created and no sign-in is needed. */
export async function createProjectReviewInvite(projectId, admin, ttlDays = REVIEW_INVITE_DAYS) {
  const project = await one("select * from project_enquiries where id = $1", [projectId]);
  if (!project) throw fail("That project enquiry was not found.", 404);
  if (project.payment_status !== "Paid") {
    throw fail("Mark the project payment as Paid before you send a review link.", 400, "PROJECT_NOT_PAID");
  }
  if (project.status !== "Completed") {
    throw fail("Mark the project Complete before you send a review link.", 400, "PROJECT_NOT_COMPLETE");
  }
  const existing = await one(
    "select id from reviews where project_enquiry_id = $1",
    [project.id]
  );
  if (existing) throw fail("This customer has already reviewed this project.", 409, "REVIEW_EXISTS");

  const { token, hash } = makeInviteToken();
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
  await one(
    `insert into review_invites (project_enquiry_id, token_hash, expires_at, sent_to, sent_at, created_by)
     values ($1, $2, $3, $4, now(), $5)
     returning id`,
    [project.id, hash, expiresAt.toISOString(), String(project.email || "").toLowerCase(), admin?.id || null]
  );

  const link = inviteLink(token);
  let delivered = false;
  let error = "";
  try {
    const result = await sendReviewInviteEmail(
      {
        firstName: firstNameOf(project.full_name),
        serviceName: serviceNameOf(project.service, project.service),
        link,
      },
      project.email
    );
    delivered = Boolean(result?.delivered);
    if (!delivered) error = result?.failures?.join(" | ") || "Email was not delivered.";
  } catch (sendError) {
    error = sendError.message || "Email was not delivered.";
  }

  return {
    ok: true,
    delivered,
    message: delivered
      ? "The review link was emailed to the customer. It works once and expires in 30 days."
      : "The review link was created, but the email could not be delivered. Check the email settings and send it again.",
    emailError: error,
    expiresAt,
  };
}

/* ---------- Operator side ---------- */

export function adminReview(row) {
  return {
    id: row.id,
    firstName: firstNameOf(row.customer_name),
    fullName: row.customer_name,
    serviceLabel: row.service_label || "",
    stars: Number(row.stars),
    text: row.body,
    status: row.status,
    source: row.source,
    reviewedAt: row.reviewed_at,
    approvedAt: row.approved_at,
  };
}

export async function adminReviewList() {
  const rows = await query(
    `select * from reviews
      order by case status when 'pending' then 0 when 'approved' then 1 else 2 end,
               reviewed_at desc
      limit 500`
  );
  const reviews = rows.map(adminReview);
  return {
    pending: reviews.filter((review) => review.status === "pending"),
    published: reviews.filter((review) => review.status === "approved"),
    hidden: reviews.filter((review) => review.status === "hidden"),
    total: reviews.length,
  };
}

export async function setReviewStatus(id, status, adminId) {
  if (!["approved", "hidden"].includes(status)) throw fail("Choose approve or hide.", 400);
  const row = await one(
    `update reviews
        set status = $2,
            approved_at = case when $2 = 'approved' then now() else approved_at end,
            approved_by = case when $2 = 'approved' then $3 else approved_by end,
            updated_at = now()
      where id = $1
      returning *`,
    [id, status, adminId || null]
  );
  if (!row) throw fail("That review was not found.", 404);
  return adminReview(row);
}
