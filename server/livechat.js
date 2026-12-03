import jwt from "jsonwebtoken";
import { one, query } from "./db.js";
import { env } from "./env.js";
import { createNotification } from "./notify.js";
import { publishOwner, publishVisitor } from "./realtime.js";

/* Shared pieces of the human-takeover flow, used by both the dashboard routes
   and the public widget routes so the state machine lives in one place. */

export const STATUS = {
  AI: "ai_active",
  REQUESTED: "human_requested",
  HUMAN: "human_active",
  RESOLVED: "resolved",
};

/* Rows written before the lifecycle existed use 'open'. */
export function normalizeStatus(status) {
  return status === "open" || !status ? STATUS.AI : status;
}

export function statusLabel(status) {
  switch (normalizeStatus(status)) {
    case STATUS.REQUESTED:
      return "Human requested";
    case STATUS.HUMAN:
      return "Human active";
    case STATUS.RESOLVED:
      return "Resolved";
    default:
      return "AI active";
  }
}

export const humanOwns = (conversation) =>
  normalizeStatus(conversation?.status) === STATUS.HUMAN;

/* AI must not answer while a human request is pending or a person is typing. */
export const aiPaused = (conversation) => {
  const status = normalizeStatus(conversation?.status);
  return status === STATUS.REQUESTED || status === STATUS.HUMAN;
};

/* A visitor may subscribe to their own conversation's live stream, and nothing
   else. The token is signed with the server session secret and names both the
   conversation and the browser's stable visitor id. */
export function visitorStreamToken(conversation) {
  return jwt.sign(
    {
      scope: "widget-stream",
      conversationId: conversation.id,
      visitorKey: conversation.visitor_key || "",
    },
    env.sessionSecret,
    { expiresIn: "12h" }
  );
}

export function readVisitorStreamToken(token) {
  try {
    const payload = jwt.verify(String(token || ""), env.sessionSecret);
    if (payload?.scope !== "widget-stream" || !payload.conversationId) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function findOwnedConversation(userId, conversationId) {
  return one("select * from conversations where id = $1 and user_id = $2", [
    conversationId,
    userId,
  ]);
}

export async function addSystemMessage(conversationId, content) {
  const row = await one(
    `insert into messages (conversation_id, role, content, author, status)
     values ($1, 'assistant', $2, 'system', 'done')
     returning *`,
    [conversationId, content]
  );
  await query("update conversations set last_message_at = now(), updated_at = now() where id = $1", [
    conversationId,
  ]);
  publishVisitor(conversationId, "message", { message: shapeMessage(row) });
  return row;
}

/* Status lines are written once per conversation. Accepting, taking over or
   reloading can run the same transition more than once, so without this the
   visitor would see the same "joined" notice stacked under later messages. */
export async function addSystemMessageOnce(conversationId, content) {
  const existing = await one(
    `select id from messages
      where conversation_id = $1 and author = 'system' and content = $2
      limit 1`,
    [conversationId, content]
  );
  if (existing) return null;
  return addSystemMessage(conversationId, content);
}

export const shapeMessage = (row) =>
  row
    ? {
        id: row.id,
        role: row.role,
        author: row.author || (row.role === "user" ? "visitor" : "ai"),
        content: row.content,
        clientId: row.client_id || null,
        status: row.status || "done",
        createdAt: row.created_at,
      }
    : null;

/* Tell the owner (and their phone) that a visitor asked for a person, and the
   assigned support representative as well when the conversation already
   belongs to one. The same notification is what the dashboard centre,
   email and push all read, so one request can never produce two alerts for
   the same person. */
export async function notifyHumanRequest({ conversation, assistant }) {
  const title = "New Human Support Request";
  const body = "A visitor is requesting assistance from your business.";
  /* Each genuine request increments the server-owned sequence, so a repeated
     click, a refresh or a retried call cannot trigger a second notification,
     while a new request in the same second still does. */
  const stamp =
    Number(conversation.human_request_seq || 0) > 0
      ? String(conversation.human_request_seq)
      : new Date(conversation.human_requested_at || Date.now()).toISOString().slice(0, 19);
  /* The email has to be useful on a phone: who is asking, how to reach them and
     what they last said, not just "a visitor needs help". */
  const last = await one(
    `select content from messages
      where conversation_id = $1 and role = 'user'
      order by created_at desc limit 1`,
    [conversation.id]
  );
  const preview = String(last?.content || "").trim().slice(0, 400);
  const reference = `CHAT-${String(conversation.id).slice(0, 8).toUpperCase()}`;
  const wait = Number(conversation.human_wait_minutes || 0);
  const link = `/dashboard?tab=live&conversation=${conversation.id}`;
  const owner = await createNotification({
    userId: conversation.user_id,
    kind: "human_request",
    level: "warning",
    title,
    body,
    link,
    conversationId: conversation.id,
    dedupeKey: `human-request:${conversation.id}:${stamp}`,
    emailSubject: `${title} — ${assistant?.name || "website chat"} (${reference})`,
    emailText: [
      body,
      `Reference: ${reference}`,
      wait ? `Expected connection time: ${wait} minute${wait === 1 ? "" : "s"}` : "",
      `Time: ${new Date(conversation.human_requested_at || Date.now()).toLocaleString("en-GB")}`,
      conversation.visitor_name ? `Visitor: ${conversation.visitor_name}` : "Visitor: name not given yet",
      conversation.visitor_email ? `Email: ${conversation.visitor_email}` : "",
      conversation.visitor_phone ? `Phone: ${conversation.visitor_phone}` : "",
      conversation.visitor_service ? `Needs: ${conversation.visitor_service}` : "",
      preview ? `Last message from the visitor: "${preview}"` : "",
      "Open the conversation, take it over and reply from Live Chat in your dashboard.",
    ]
      .filter(Boolean)
      .join("\n"),
    /* No visitor name or message text on a lock screen. */
    pushBody: wait
      ? `A visitor is waiting for a person (expected within ${wait} min).`
      : body,
    tag: `sbd-human-request-${conversation.id}`,
    forcePush: true,
    requireInteraction: true,
    priority: "high",
  });

  /* The representative this conversation already belongs to is the person who
     must act on it. The owner still hears about it, so nothing is silently
     routed away, but the representative gets their own addressed notification
     (dashboard centre, email and push) rather than relying on the owner. */
  const assignee = conversation.human_assigned_to || "";
  if (assignee && assignee !== conversation.user_id) {
    const who = conversation.visitor_name || "A website visitor";
    await createNotification({
      userId: assignee,
      kind: "human_request",
      level: "warning",
      title: "A customer is waiting for you",
      body: `${who} is asking for a human in a conversation assigned to you.`,
      link,
      conversationId: conversation.id,
      dedupeKey: `human-request-staff:${conversation.id}:${stamp}`,
      emailSubject: `A customer is waiting for you — ${reference}`,
      emailText: [
        `${who} asked for a human in a conversation assigned to you.`,
        `Reference: ${reference}`,
        "The visitor is waiting in the website chat.",
        conversation.visitor_name ? `Visitor: ${conversation.visitor_name}` : "",
        conversation.visitor_email ? `Email: ${conversation.visitor_email}` : "",
        conversation.visitor_phone ? `Phone: ${conversation.visitor_phone}` : "",
        conversation.visitor_service ? `Needs: ${conversation.visitor_service}` : "",
        preview ? `Last message from the visitor: "${preview}"` : "",
        "Open the conversation in your support inbox and reply.",
      ]
        .filter(Boolean)
        .join("\n"),
      pushBody: `${who} is waiting for a human.`,
      tag: `sbd-human-request-staff-${conversation.id}`,
      forcePush: true,
      requireInteraction: true,
      priority: "high",
    });
  }

  return owner;
}

/* The visitor left their name and contact details after the expected wait
   elapsed. Saved on the existing request, and announced once. */
export async function notifyHumanContact({ conversation, contact }) {
  const who = contact?.name || conversation.visitor_name || "A website visitor";
  const reference = `CHAT-${String(conversation.id).slice(0, 8).toUpperCase()}`;
  return createNotification({
    userId: conversation.user_id,
    kind: "human_contact",
    level: "info",
    title: "Contact details received",
    body: `${who} left contact details after waiting for a human.`,
    link: `/dashboard?tab=live&filter=missed&conversation=${conversation.id}`,
    conversationId: conversation.id,
    dedupeKey: `human-contact:${conversation.id}`,
    emailSubject: `Contact details received — ${reference}`,
    emailText: [
      `${who} waited for a human and then left their details.`,
      `Reference: ${reference}`,
      contact?.name ? `Name: ${contact.name}` : "",
      contact?.email ? `Email: ${contact.email}` : "",
      contact?.phone ? `Phone: ${contact.phone}` : "",
      contact?.message ? `Message: ${contact.message}` : "",
      "The request stays open in Missed requests so you can contact them.",
    ]
      .filter(Boolean)
      .join("\n"),
    pushBody: `${who} left contact details after waiting for a human.`,
    tag: `sbd-human-contact-${conversation.id}`,
    forcePush: true,
  });
}

/* The visitor ended the chat from the widget. The owner hears about it once,
   through the same notification centre/email/push used by every other support
   event, and both ends then read the same resolved status. */
export async function notifyConversationEnded({ conversation }) {
  const who = conversation.visitor_name || "A website visitor";
  const reference = `CHAT-${String(conversation.id).slice(0, 8).toUpperCase()}`;
  const stamp = new Date(conversation.resolved_at || Date.now()).toISOString().slice(0, 19);
  return createNotification({
    userId: conversation.user_id,
    kind: "conversation_ended",
    level: "info",
    title: "Customer ended the conversation",
    body: `${who} ended the chat. The full history is kept in Resolved.`,
    link: `/dashboard?tab=live&filter=resolved&conversation=${conversation.id}`,
    conversationId: conversation.id,
    dedupeKey: `conversation-ended:${conversation.id}:${stamp}`,
    emailSubject: `Conversation ended by the customer — ${reference}`,
    emailText: [
      `${who} ended the website chat.`,
      `Reference: ${reference}`,
      "The full conversation history is kept in the Resolved view of Live Chat.",
    ].join("\n"),
    pushBody: `${who} ended the chat.`,
    tag: `sbd-ended-${conversation.id}`,
  });
}

/* Server-owned countdown state. Every browser derives its timer from these
   timestamps, so refreshing, closing or reopening the chat cannot restart it. */
export function supportState(conversation, now = Date.now()) {
  const requestedAt = conversation?.human_requested_at || null;
  const expiresAt = conversation?.human_expires_at || null;
  const waitMinutes = conversation?.human_wait_minutes ?? null;
  const expiresMs = expiresAt ? new Date(expiresAt).getTime() : null;
  /* Once a person accepted (or the chat ended) the wait is over: no remaining
     time is reported, so no client can keep showing a countdown. */
  const stopped =
    Boolean(conversation?.human_accepted_at) ||
    conversation?.status === "human_active" ||
    conversation?.status === "resolved" ||
    Boolean(conversation?.takeover);
  const remainingSeconds =
    stopped || expiresMs === null ? null : Math.max(0, Math.round((expiresMs - now) / 1000));
  return {
    requestedAt,
    expiresAt,
    waitMinutes,
    remainingSeconds,
    expired: Boolean(conversation?.human_expired_at) || (expiresMs !== null && expiresMs <= now),
    acceptedAt: conversation?.human_accepted_at || null,
  };
}

/* A visitor replied while a person is handling the chat. One notification per
   message, and never more than one every 30 seconds per conversation. */
export async function notifyVisitorMessage({ conversation, message, assignedTo }) {
  const recent = await one(
    `select 1 from notifications
      where user_id = $1 and kind = 'visitor_message' and conversation_id = $2
        and created_at > now() - interval '30 seconds'
      limit 1`,
    [conversation.user_id, conversation.id]
  );
  if (recent) return { inserted: false };

  const who = conversation.visitor_name || "A website visitor";
  return createNotification({
    userId: assignedTo || conversation.user_id,
    kind: "visitor_message",
    level: "info",
    title: "New message from a visitor",
    body: `${who} replied in a conversation you are handling.`,
    link: `/dashboard?tab=live&conversation=${conversation.id}`,
    conversationId: conversation.id,
    dedupeKey: `visitor-message:${message.id}`,
    emailSubject: "New message in a live chat you are handling",
    emailText: `${who} sent another message in a conversation you have taken over. Open Live Chat to reply.`,
    pushBody: `${who} replied in a live chat.`,
    tag: `sbd-visitor-${conversation.id}`,
  });
}

/* Publish a message to both ends: the owner's inbox and the visitor widget. */
export function broadcastMessage(conversation, message) {
  const payload = { conversationId: conversation.id, message: shapeMessage(message) };
  publishOwner(conversation.user_id, "message", payload);
  publishVisitor(conversation.id, "message", payload);
}

export function broadcastStatus(conversation) {
  const payload = {
    conversationId: conversation.id,
    status: normalizeStatus(conversation.status),
    takeover: humanOwns(conversation),
    assignedTo: conversation.human_assigned_to || null,
  };
  publishOwner(conversation.user_id, "conversation", payload);
  publishVisitor(conversation.id, "conversation", payload);
}
