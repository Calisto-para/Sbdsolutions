import express from "express";
import { z } from "zod";
import { query } from "../db.js";
import { requireOwnerAuth } from "../auth.js";

const router = express.Router();

const searchTerm = (value) => `%${String(value || "").trim().replace(/[%_]/g, "")}%`;

/* Conversion stages a business can move an enquiry through. The stage is
   stored on the business's own lead row only; it never changes the visitor's
   conversation or notifies anyone. */
const LEAD_STATUSES = ["new", "contacted", "qualified", "converted", "lost"];

/* Enquiries the assistants collected from website visitors. */
router.get("/", requireOwnerAuth, async (req, res, next) => {
  try {
    const q = searchTerm(req.query.q);
    const rows = await query(
      `select l.*, a.name as assistant_name, c.title as conversation_title, c.channel
         from leads l
         join assistants a on a.id = l.assistant_id
         left join conversations c on c.id = l.conversation_id
        where l.user_id = $1
          and ($2 = '%%'
               or l.name ilike $2
               or l.email ilike $2
               or l.phone ilike $2
               or l.service ilike $2)
        order by l.created_at desc
        limit 200`,
      [req.user.id, q]
    );

    res.json({
      leads: rows.map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        phone: row.phone,
        service: row.service,
        source: row.source,
        status: row.status,
        assistantName: row.assistant_name,
        conversationId: row.conversation_id,
        conversationTitle: row.conversation_title,
        channel: row.channel,
        createdAt: row.created_at,
      })),
      total: rows.length,
    });
  } catch (error) {
    next(error);
  }
});

/* Update the conversion stage of one of this business's leads. A lead id from
   another business answers 404 exactly like a missing record. */
router.patch("/:id", requireOwnerAuth, async (req, res, next) => {
  try {
    const parsed = z
      .object({ status: z.enum(LEAD_STATUSES) })
      .safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: "Choose a valid lead status." });
    }
    const row = await query(
      `update leads set status = $3, updated_at = now()
        where id = $1 and user_id = $2
        returning id, status`,
      [req.params.id, req.user.id, parsed.data.status]
    );
    if (!row.length) return res.status(404).json({ error: "Lead not found." });
    res.json({ lead: { id: row[0].id, status: row[0].status }, message: "Lead status updated." });
  } catch (error) {
    next(error);
  }
});

export { LEAD_STATUSES };
export default router;
