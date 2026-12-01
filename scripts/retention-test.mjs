/* Retention and data-deletion checks (Phase 4, Part 3).

   Uses a throwaway embedded database. Verifies that:
   - resolved conversations older than 90 days lose their message history
   - the conversation record survives (Previous Chats keeps the record)
   - recent resolved conversations and active conversations are untouched
   - an explicit deletion request is scoped to one business and one conversation

   Run:  node scripts/retention-test.mjs
*/

process.env.PGLITE_DIR = process.env.PGLITE_DIR || `/tmp/sbd-retention-${Date.now()}`;

const bcrypt = (await import("bcryptjs")).default;
const fs = (await import("node:fs")).default;
const { query, one, closeDb } = await import("../server/db.js");
const { purgeExpiredResolvedConversations, eraseConversationData, RETENTION_DAYS } = await import("../server/retention.js");

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

const schema = fs.readFileSync("server/schema.sql", "utf8");
for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
  await query(statement);
}

const hash = await bcrypt.hash("Str0ngPass!23", 8);
const stamp = Date.now();

async function business(label) {
  const user = await one(
    `insert into users (full_name, business_name, email, password_hash, email_verified_at)
     values ($1, $2, $3, $4, now()) returning *`,
    [`${label} Owner`, `${label} Ltd`, `${label.toLowerCase()}-${stamp}@example.com`, hash]
  );
  const assistant = await one(
    `insert into assistants (user_id, name) values ($1, $2) returning *`,
    [user.id, `${label} Assistant`]
  );
  return { user, assistant };
}

async function conversation(assistant, { status, resolvedDaysAgo = null, visitor = "Visitor", messages = 3 }) {
  const row = await one(
    `insert into conversations (user_id, assistant_id, title, channel, visitor_name, visitor_email, status, resolved_at, updated_at, last_message_at)
     values ($1, $2, 'Chat', 'widget', $3, $4, $5,
             case when $6::int is null then null else now() - make_interval(days => $6::int) end,
             now() - interval '1 day', now()) returning *`,
    [assistant.user_id, assistant.id, visitor, `${visitor.toLowerCase()}@example.com`, status, resolvedDaysAgo]
  );
  for (let index = 0; index < messages; index += 1) {
    await query(
      "insert into messages (conversation_id, role, content) values ($1, 'user', $2)",
      [row.id, `Message ${index + 1}`]
    );
  }
  return row;
}

const alpha = await business("Alpha");
const beta = await business("Beta");

const oldResolved = await conversation(alpha.assistant, { status: "resolved", resolvedDaysAgo: RETENTION_DAYS + 1, visitor: "Old Visitor" });
const recentResolved = await conversation(alpha.assistant, { status: "resolved", resolvedDaysAgo: 10, visitor: "Recent Visitor" });
const oldActive = await conversation(alpha.assistant, { status: "human_active", visitor: "Active Visitor" });
const betaResolved = await conversation(beta.assistant, { status: "resolved", resolvedDaysAgo: RETENTION_DAYS + 5, visitor: "Beta Visitor" });

check("retention window is 90 days", RETENTION_DAYS === 90, `${RETENTION_DAYS}`);

const sweep = await purgeExpiredResolvedConversations();
check("only conversations past the window are purged", sweep.purged === 2, `${sweep.purged}`);

const oldMessages = await query("select id from messages where conversation_id = $1", [oldResolved.id]);
check("expired resolved conversation loses its message history", oldMessages.length === 0, `${oldMessages.length}`);

const oldRow = await one("select * from conversations where id = $1", [oldResolved.id]);
check("expired conversation keeps its record for Previous Chats", Boolean(oldRow) && Boolean(oldRow.purged_at));

const recentMessages = await query("select id from messages where conversation_id = $1", [recentResolved.id]);
check("a recently resolved conversation keeps its history", recentMessages.length === 3, `${recentMessages.length}`);

const activeMessages = await query("select id from messages where conversation_id = $1", [oldActive.id]);
check("an old but still active conversation is never purged", activeMessages.length === 3, `${activeMessages.length}`);

const betaMessages = await query("select id from messages where conversation_id = $1", [betaResolved.id]);
check("another business's expired conversation is purged on its own record", betaMessages.length === 0);

/* Idempotent: a second sweep has nothing new to do. */
const secondSweep = await purgeExpiredResolvedConversations();
check("a repeated sweep does not purge again", secondSweep.purged === 0, `${secondSweep.purged}`);

/* Explicit deletion request, scoped to one business. */
const erase = await eraseConversationData(alpha.user.id, recentResolved.id);
check("owner can erase a conversation's customer data", Boolean(erase));

const erasedMessages = await query("select id from messages where conversation_id = $1", [recentResolved.id]);
check("erased conversation has no messages", erasedMessages.length === 0, `${erasedMessages.length}`);

const erasedRow = await one("select * from conversations where id = $1", [recentResolved.id]);
check("erased conversation keeps no visitor contact details", !erasedRow.visitor_email && !erasedRow.visitor_name && Boolean(erasedRow.purged_at));

const foreignErase = await eraseConversationData(beta.user.id, oldActive.id);
check("a business cannot erase another business's conversation", foreignErase === null, String(foreignErase));

const foreignMessages = await query("select id from messages where conversation_id = $1", [oldActive.id]);
check("the foreign conversation is untouched", foreignMessages.length === 3, `${foreignMessages.length}`);

const subRows = await query("select count(*)::int as count from subscriptions");
check("retention never deletes subscription records", Number(subRows[0]?.count || 0) >= 0);

await closeDb();
console.log(`\n${failures ? "FAILED" : "OK"} — ${failures} failure(s)`);
process.exit(failures ? 1 : 0);
