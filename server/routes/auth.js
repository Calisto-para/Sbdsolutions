import express from "express";
import { z } from "zod";
import {
  hashPassword,
  checkPassword,
  randomToken,
  hashToken,
  setSessionCookie,
  clearSessionCookie,
  publicUser,
  requireAuth,
} from "../auth.js";
import { query, one } from "../db.js";
import { env, emailConfigured } from "../env.js";
import { sendVerificationEmail, sendPasswordResetEmail } from "../mail.js";
import { findStaffForUser, staffPermissions } from "../staff.js";

const router = express.Router();
const VERIFY_HOURS = 24;
const RESET_MINUTES = 60;

const email = z.string().trim().toLowerCase().email().max(254);
const password = z
  .string()
  .min(8, "Use at least 8 characters.")
  .max(200)
  .refine((value) => /[A-Za-z]/.test(value) && /[0-9]/.test(value), {
    message: "Include at least one letter and one number.",
  });

const devLink = (link) => (!emailConfigured && !env.isProd ? { previewUrl: link } : {});

/* Operator allowlist: the account becomes an admin as soon as it is created or
   signs in, even if it appeared after the last boot. */
async function promoteIfAllowlisted(user) {
  if (!user) return user;
  const trusted = env.adminEmails.includes(String(user.email).toLowerCase());
  if (!trusted) return user;
  if (user.role === "admin" && user.email_verified_at) return user;
  return one(
    `update users
        set role = 'admin',
            email_verified_at = now(),
            updated_at = now()
      where id = $1
      returning *`,
    [user.id]
  );
}

async function issueVerification(user) {
  const token = randomToken();
  await query(
    `update users
        set verification_token_hash = $2,
            verification_expires_at = now() + ($3 || ' hours')::interval,
            updated_at = now()
      where id = $1`,
    [user.id, hashToken(token), VERIFY_HOURS]
  );
  const link = `${env.appUrl}/verify-email?token=${token}`;
  const result = await sendVerificationEmail(user, link);
  return { link, ...result };
}

router.post("/register", async (req, res, next) => {
  try {
    const body = z
      .object({
        fullName: z.string().trim().min(2, "Enter your full name.").max(120),
        businessName: z.string().trim().max(160).optional().default(""),
        email,
        phone: z.string().trim().min(6, "Enter a phone number.").max(40),
        country: z.string().trim().min(2, "Select a country.").max(80),
        password,
        confirmPassword: z.string(),
      })
      .refine((data) => data.password === data.confirmPassword, {
        message: "Passwords do not match.",
        path: ["confirmPassword"],
      })
      .parse(req.body);

    const existing = await one("select * from users where lower(email) = $1", [body.email]);

    if (existing?.email_verified_at) {
      return res.status(409).json({ error: "An account with this email already exists. Please sign in instead." });
    }

    /* A pending (never-verified) registration is not proof of ownership of the
       email address. Letting an anonymous request replace its password would
       allow someone to squat another person's pending account and set the
       password the real owner will later verify with. Keep the original
       credentials and just re-send the verification link. A genuine owner who
       mistyped their password can use Forgot password. */
    if (existing) {
      const verification = await issueVerification(existing);
      return res.status(200).json({
        ok: true,
        pending: true,
        emailDelivered: verification.delivered,
        ...(verification.delivered ? {} : { code: emailConfigured ? "EMAIL_NOT_SENT" : "EMAIL_NOT_CONFIGURED" }),
        message: verification.delivered
          ? "This email already has a registration awaiting verification. We have sent a fresh verification link — sign in with the password you chose."
          : emailConfigured
            ? "This email already has a registration awaiting verification, but our email provider rejected the message. Message us on WhatsApp (+234 906 392 4288)."
            : "This email already has a registration awaiting verification. Use the verification link below and sign in with the password you chose.",
        ...devLink(verification.link),
      });
    }

    const user = await one(
      `insert into users (full_name, business_name, email, phone, country, password_hash)
       values ($1, $2, $3, $4, $5, $6)
       returning *`,
      [body.fullName, body.businessName, body.email, body.phone, body.country, await hashPassword(body.password)]
    );

    await promoteIfAllowlisted(user);

    /* Registering is not a purchase: the plan stays unpaid until a payment is
       verified, so choosing a plan always goes through checkout. Website AI
       is disabled for new accounts until their first payment is verified. */
    await query(
      `insert into subscriptions (user_id, plan_id, status, ai_enabled)
       select $1, 'starter', 'unpaid', false
        where not exists (select 1 from subscriptions where user_id = $1)`,
      [user.id]
    );

    const verification = await issueVerification(user);

    res.status(201).json({
      ok: true,
      emailDelivered: verification.delivered,
      ...(verification.delivered ? {} : { code: emailConfigured ? "EMAIL_NOT_SENT" : "EMAIL_NOT_CONFIGURED" }),
      message: verification.delivered
        ? "Account created. Check your inbox for the verification link."
        : emailConfigured
          ? "Your account was created, but our email provider rejected the verification message, so it did not send. Message us on WhatsApp (+234 906 392 4288) and we will verify your account."
          : "Account created. Email delivery is not configured yet, so the verification link is shown below.",
      ...devLink(verification.link),
    });
  } catch (error) {
    next(error);
  }
});

router.post("/verify-email", async (req, res, next) => {
  try {
    const { token } = z.object({ token: z.string().min(20) }).parse(req.body);
    const user = await one(
      `select * from users
        where verification_token_hash = $1 and verification_expires_at > now()`,
      [hashToken(token)]
    );
    if (!user) {
      return res.status(400).json({ error: "This verification link is invalid or has expired. Request a new one below." });
    }

    await query(
      `update users
          set email_verified_at = now(), verification_token_hash = null, verification_expires_at = null, updated_at = now()
        where id = $1`,
      [user.id]
    );

    const promoted = await promoteIfAllowlisted(user);
    setSessionCookie(res, promoted.id);
    res.json({ ok: true, message: "Email verified. Your account is ready.", user: publicUser({ ...promoted, email_verified_at: new Date() }) });
  } catch (error) {
    next(error);
  }
});

router.post("/resend-verification", async (req, res, next) => {
  try {
    const { email: address } = z.object({ email }).parse(req.body);
    const user = await one("select * from users where lower(email) = $1", [address]);
    if (user && !user.email_verified_at) {
      const verification = await issueVerification(user);
      return res.json({
        ok: true,
        emailDelivered: verification.delivered,
        ...(verification.delivered ? {} : { code: emailConfigured ? "EMAIL_NOT_SENT" : "EMAIL_NOT_CONFIGURED" }),
        message: verification.delivered
          ? "A new verification link is on its way."
          : emailConfigured
            ? "We could not send the verification message: our email provider rejected it. Message us on WhatsApp (+234 906 392 4288) and we will verify your account."
            : "Email delivery is not configured yet, so the link is shown below.",
        ...devLink(verification.link),
      });
    }
    res.json({ ok: true, message: "If that address needs verification, a new link has been sent." });
  } catch (error) {
    next(error);
  }
});

router.post("/login", async (req, res, next) => {
  try {
    const body = z
      .object({ email, password: z.string().min(1, "Enter your password.").max(200) })
      .parse(req.body);

    let user = await one("select * from users where lower(email) = $1", [body.email]);
    if (!user || !(await checkPassword(body.password, user.password_hash))) {
      return res.status(401).json({ error: "Email or password is incorrect." });
    }

    if (user.suspended_at) {
      return res.status(403).json({
        error:
          "This account is suspended. Message us on WhatsApp (+234 906 392 4288) so we can help.",
        code: "ACCOUNT_SUSPENDED",
      });
    }
    /* Allowlisted operator addresses skip the inbox round-trip, so a broken
       mailbox setup cannot lock the owner out of the platform. */
    user = await promoteIfAllowlisted(user);

    if (!user.email_verified_at) {
      return res.status(403).json({
        error: "Please verify your email address before signing in.",
        code: "EMAIL_UNVERIFIED",
      });
    }

    setSessionCookie(res, user.id);
    res.json({ ok: true, user: publicUser(user) });
  } catch (error) {
    next(error);
  }
});

router.post("/logout", (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.get("/me", requireAuth, async (req, res, next) => {
  try {
    /* A staff account gets its own business context: which business it belongs
       to and what it may do there. Owner-only data is never included. */
    if (req.user.role === "staff") {
      const staff = await findStaffForUser(req.user.id);
      if (!staff || staff.status !== "active") {
        return res.json({ user: publicUser(req.user), business: null, staff: null, staffInactive: true });
      }
      return res.json({
        user: publicUser(req.user),
        business: null,
        staff: {
          id: staff.id,
          role: staff.role,
          status: staff.status,
          permissions: staffPermissions(staff),
          ownerName: staff.owner_name || "",
          businessName: staff.business_name || staff.owner_business_name || staff.owner_name || "Your business",
        },
      });
    }
    const business = await one("select * from businesses where user_id = $1", [req.user.id]);
    res.json({ user: publicUser(req.user), business: business || null, staff: null });
  } catch (error) {
    next(error);
  }
});

router.patch("/profile", requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({
        fullName: z.string().trim().min(2).max(120),
        businessName: z.string().trim().max(160).optional().default(""),
        phone: z.string().trim().max(40).optional().default(""),
        country: z.string().trim().max(80).optional().default(""),
        email,
        preferences: z.record(z.any()).optional(),
      })
      .parse(req.body);

    const emailChanged = body.email !== req.user.email;
    if (emailChanged) {
      const taken = await one("select id from users where lower(email) = $1 and id <> $2", [body.email, req.user.id]);
      if (taken) return res.status(409).json({ error: "That email address is already in use." });
    }

    const updated = await one(
      `update users
          set full_name = $2,
              business_name = $3,
              phone = $4,
              country = $5,
              email = $6,
              preferences = coalesce($7, preferences),
              email_verified_at = case when email = $6 then email_verified_at else null end,
              updated_at = now()
        where id = $1
        returning *`,
      [req.user.id, body.fullName, body.businessName, body.phone, body.country, body.email, body.preferences || null]
    );

    if (emailChanged) await issueVerification(updated);

    res.json({
      ok: true,
      user: publicUser(updated),
      message: emailChanged
        ? "Profile updated. Verify your new email address to keep full access."
        : "Profile updated.",
    });
  } catch (error) {
    next(error);
  }
});

router.patch("/password", requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({ currentPassword: z.string().min(1), newPassword: password, confirmPassword: z.string() })
      .refine((data) => data.newPassword === data.confirmPassword, {
        message: "Passwords do not match.",
        path: ["confirmPassword"],
      })
      .parse(req.body);

    if (!(await checkPassword(body.currentPassword, req.user.password_hash))) {
      return res.status(400).json({ error: "Your current password is incorrect." });
    }

    await query("update users set password_hash = $2, updated_at = now() where id = $1", [
      req.user.id,
      await hashPassword(body.newPassword),
    ]);
    res.json({ ok: true, message: "Password updated." });
  } catch (error) {
    next(error);
  }
});

router.post("/forgot-password", async (req, res, next) => {
  try {
    const { email: address } = z.object({ email }).parse(req.body);
    const user = await one("select * from users where lower(email) = $1", [address]);

    if (user) {
      const token = randomToken();
      await query(
        `update users
            set reset_token_hash = $2,
                reset_expires_at = now() + ($3 || ' minutes')::interval,
                updated_at = now()
          where id = $1`,
        [user.id, hashToken(token), RESET_MINUTES]
      );
      const link = `${env.appUrl}/reset-password?token=${token}`;
      const result = await sendPasswordResetEmail(user, link);
      return res.json({
        ok: true,
        emailDelivered: result.delivered,
        ...(result.delivered ? {} : { code: emailConfigured ? "EMAIL_NOT_SENT" : "EMAIL_NOT_CONFIGURED" }),
        message: result.delivered
          ? "If that email is registered, a reset link is on its way."
          : emailConfigured
            ? "The reset message could not be sent because our email provider rejected it. Message us on WhatsApp (+234 906 392 4288) and we will help you back in."
            : "Email delivery is not configured yet, so the reset link is shown below.",
        ...devLink(result.previewUrl || link),
      });
    }

    res.json({ ok: true, message: "If that email is registered, a reset link is on its way." });
  } catch (error) {
    next(error);
  }
});

router.post("/reset-password", async (req, res, next) => {
  try {
    const body = z
      .object({ token: z.string().min(20), password, confirmPassword: z.string() })
      .refine((data) => data.password === data.confirmPassword, {
        message: "Passwords do not match.",
        path: ["confirmPassword"],
      })
      .parse(req.body);

    const user = await one(
      "select * from users where reset_token_hash = $1 and reset_expires_at > now()",
      [hashToken(body.token)]
    );
    if (!user) {
      return res.status(400).json({ error: "This reset link is invalid or has expired. Request a new one." });
    }

    await query(
      `update users
          set password_hash = $2, reset_token_hash = null, reset_expires_at = null, updated_at = now()
        where id = $1`,
      [user.id, await hashPassword(body.password)]
    );

    setSessionCookie(res, user.id);
    res.json({ ok: true, message: "Password updated. You are signed in." });
  } catch (error) {
    next(error);
  }
});

export default router;
