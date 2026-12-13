import express from "express";
import { requireOwnerAuth } from "../auth.js";
import { whatsappSummary } from "../whatsapp.js";

/* Customer side, read only. The owner sees the WhatsApp channel, the plan,
   replies used and replies left. There is no provider setting here yet. */
const router = express.Router();

router.get("/", requireOwnerAuth, async (req, res, next) => {
  try {
    res.json(await whatsappSummary(req.user.id));
  } catch (error) {
    next(error);
  }
});

export default router;
