import { query } from "./db.js";

/* Conversation retention.
 *
 * Resolved conversations keep their full message history for 90 days. After
 * that, the message history is deleted automatically and the conversation row
 * is marked purged_at so Previous Chats keeps a record (and billing, analytics
 * and subscription history are untouched). Active conversations are never
 * purged, however old they are.
 *
 * Deletion is bounded and scoped by status + resolved_at only, so it can never
 * remove another business's data or any row that is not resolved.
 */

export const RETENTION_DAYS = Math.max(
  1,
  Number(process.env.RETENTION_DAYS || 0) || 90
);

export async function purgeExpiredResolvedConversations({ limit = 200, days = RETENTION_DAYS } = {}) {
  const rows = await query(
    `with due as (
       select id from conversations
        where status = 'resolved'
          and purged_at is null
          and coalesce(resolved_at, updated_at) <= now() - ($1 || ' days')::interval
        order by coalesce(resolved_at, updated_at) asc
        limit $2
     ),
     removed as (
       delete from messages where conversation_id in (select id from due)
     )
     update conversations c
        set purged_at = now(), updated_at = now()
       from due
      where c.id = due.id
      returning c.id, c.user_id`,
    [String(days), Math.max(1, Math.min(1000, Number(limit) || 200))]
  );
  /* `removed` is a data-modifying CTE: it runs even though its rows are not
     selected, and must be referenced to keep PostgreSQL happy. */
  return { purged: rows.length, conversationIds: rows.map((row) => row.id) };
}

/* Explicit customer data deletion request, scoped to one conversation of one
   business. Removes the transcript, visitor contact fields and the linked lead,
   and never touches other conversations, payments or staff records. */
export async function eraseConversationData(ownerId, conversationId) {
  const conversation = await query(
    "select id from conversations where id = $1 and user_id = $2",
    [conversationId, ownerId]
  );
  if (!conversation.length) return null;
  await query("delete from messages where conversation_id = $1", [conversationId]);
  await query("delete from leads where conversation_id = $1 and user_id = $2", [conversationId, ownerId]);
  await query(
    `update conversations
        set visitor_name = '', visitor_email = '', visitor_phone = '', visitor_service = '',
            visitor_id = '', visitor_key = '', human_contact = '{}'::jsonb,
            title = 'Deleted conversation', purged_at = now(), updated_at = now()
      where id = $1 and user_id = $2`,
    [conversationId, ownerId]
  );
  return { id: conversationId };
}

let retentionTimer = null;

export function startRetentionSweeper() {
  if (retentionTimer) return;
  const run = async () => {
    try {
      const result = await purgeExpiredResolvedConversations();
      if (result.purged) {
        console.log(`[retention] deleted message history for ${result.purged} resolved conversation(s)`);
      }
    } catch (error) {
      console.error(`[retention] sweep failed: ${error.message}`);
    }
  };
  retentionTimer = setInterval(run, 6 * 60 * 60 * 1000);
  retentionTimer.unref?.();
  /* First pass shortly after boot, so a long-idle deployment catches up. */
  setTimeout(run, 30 * 1000).unref?.();
}
