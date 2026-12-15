import express from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import {
  REVIEW_TEXT_MAX,
  inviteStatus,
  ownReview,
  publicReviews,
  reviewForUser,
  reviewerProfile,
  saveCustomerReview,
  submitInviteReview,
} from "../reviews.js";

/* Customer reviews. Two ways in:
   - a signed-in paying customer writes or edits one review in the dashboard;
   - a project customer opens the emailed single-use link. That page needs no
     account and no sign-in.
   Everything created here is pending until an operator approves it. */
const router = express.Router();

/* The public submit paths are the only write endpoints reachable without an
   account, so they carry their own limit on top of the API ceiling. */
const submitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many review submissions from this connection. Please wait a few minutes and try again." },
});

/* A rule the customer can act on (not paid, already used, expired) answers with
   its own status and a plain message. Anything unexpected still goes to the
   shared error handler. */
function sendError(res, error, next) {
  const status = Number(error?.status || 0);
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: error.message, code: error.code || "" });
  }
  return next(error);
}

const reviewSchema = z.object({
  stars: z
    .number({ message: "Choose a star rating." })
    .int("Choose a whole number of stars.")
    .min(1, "Choose between 1 and 5 stars.")
    .max(5, "Choose between 1 and 5 stars."),
  text: z
    .string()
    .trim()
    .min(10, "Write at least 10 characters so the review is useful.")
    .max(REVIEW_TEXT_MAX, `Keep your review to ${REVIEW_TEXT_MAX} characters or less.`),
});

/* Approved reviews only. With none approved the list is empty and the site
   hides the review sections. */
router.get("/", async (req, res, next) => {
  try {
    res.json(await publicReviews());
  } catch (error) {
    sendError(res, error, next);
  }
});

/* The dashboard card and page ask this before they offer the form. */
router.get("/mine", requireAuth, async (req, res, next) => {
  try {
    const profile = await reviewerProfile(req.user);
    const row = profile.eligible ? await reviewForUser(req.user.id) : null;
    res.json({ ...profile, review: ownReview(row) });
  } catch (error) {
    sendError(res, error, next);
  }
});

router.post("/", requireAuth, submitLimiter, async (req, res, next) => {
  try {
    const body = reviewSchema.parse(req.body);
    const result = await saveCustomerReview(req.user, { stars: body.stars, text: body.text });
    res.status(result.created ? 201 : 200).json({
      ...result,
      message: result.created
        ? "Thank you. Your review was sent to SBD Solutions for approval."
        : "Your changes were saved and the review goes back to approval.",
    });
  } catch (error) {
    sendError(res, error, next);
  }
});

router.patch("/mine", requireAuth, submitLimiter, async (req, res, next) => {
  try {
    const body = reviewSchema.parse(req.body);
    const result = await saveCustomerReview(req.user, { stars: body.stars, text: body.text });
    res.json({
      ...result,
      message: "Your changes were saved and the review goes back to approval.",
    });
  } catch (error) {
    sendError(res, error, next);
  }
});

/* The emailed link. No session is read and no account is created. */
router.get("/invite/:token", async (req, res, next) => {
  try {
    res.json(await inviteStatus(req.params.token));
  } catch (error) {
    sendError(res, error, next);
  }
});

router.post("/invite/:token", submitLimiter, async (req, res, next) => {
  try {
    const body = reviewSchema.parse(req.body);
    const result = await submitInviteReview(req.params.token, { stars: body.stars, text: body.text });
    res.status(201).json(result);
  } catch (error) {
    sendError(res, error, next);
  }
});

export default router;
