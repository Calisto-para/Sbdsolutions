import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { env } from "./env.js";
import { one } from "./db.js";

export const SESSION_COOKIE = "sbd_session";
const SESSION_DAYS = 7;

export function hashPassword(password) {
  return bcrypt.hash(password, 11);
}

export function checkPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

export function randomToken() {
  return crypto.randomBytes(32).toString("hex");
}

export function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function signSession(userId) {
  return jwt.sign({ sub: userId }, env.sessionSecret, { expiresIn: `${SESSION_DAYS}d` });
}

export function setSessionCookie(res, userId) {
  res.cookie(SESSION_COOKIE, signSession(userId), {
    httpOnly: true,
    sameSite: "lax",
    secure: env.cookieSecure || env.isProd,
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
    path: "/",
  });
}

export function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

export function readSession(req) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return null;
  try {
    return jwt.verify(token, env.sessionSecret);
  } catch {
    return null;
  }
}

export const publicUser = (row) => ({
  id: row.id,
  fullName: row.full_name,
  businessName: row.business_name,
  email: row.email,
  phone: row.phone,
  country: row.country,
  emailVerified: Boolean(row.email_verified_at),
  role: row.role === "admin" ? "admin" : row.role === "staff" ? "staff" : "client",
  suspended: Boolean(row.suspended_at),
  suspendedReason: row.suspended_reason || "",
  preferences: row.preferences || {},
  createdAt: row.created_at,
});

export async function requireAuth(req, res, next) {
  const session = readSession(req);
  if (!session?.sub) return res.status(401).json({ error: "Please sign in to continue." });

  const user = await one("select * from users where id = $1", [session.sub]);
  if (!user) {
    clearSessionCookie(res);
    return res.status(401).json({ error: "Please sign in to continue." });
  }

  if (user.suspended_at) {
    clearSessionCookie(res);
    return res.status(403).json({
      error: "This account is suspended. Message us on WhatsApp (+234 906 392 4288) so we can help.",
      code: "ACCOUNT_SUSPENDED",
    });
  }

  req.user = user;
  next();
}

/* Business support staff work only inside the support inbox and their own
   staff endpoints. Owner-only areas (billing, assistants, knowledge, business
   settings) refuse them server-side, whatever the interface shows. */
export function denyStaff(req, res, next) {
  if (req.user?.role === "staff") {
    return res.status(403).json({
      error: "Support staff accounts cannot access this area. Ask the business owner to make the change.",
      code: "STAFF_FORBIDDEN",
    });
  }
  next();
}

/* Business-owner authentication for owner-only routers. */
export const requireOwnerAuth = [requireAuth, denyStaff];

/* Operator endpoints answer "not found" to everyone else so the area does not
   advertise itself to signed-in clients. */
export async function requireAdmin(req, res, next) {
  const session = readSession(req);
  if (!session?.sub) return res.status(404).json({ error: "Not found." });

  const user = await one("select * from users where id = $1", [session.sub]);
  if (!user || user.role !== "admin") return res.status(404).json({ error: "Not found." });

  req.user = user;
  next();
}
