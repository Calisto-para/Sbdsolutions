import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api";

/* The human support queue. A request whose expected time elapsed is missed, not
   resolved: it stays actionable until somebody accepts it or the visitor's
   details are handled. */
const FILTERS = [
  { key: "waiting", label: "Waiting for human" },
  { key: "human", label: "Active human chats" },
  { key: "missed", label: "Missed requests" },
  { key: "resolved", label: "Resolved" },
  { key: "all", label: "All conversations" },
];

const remainingFor = (item, now, skew) => {
  if (!item?.expiresAt) return null;
  const expires = new Date(item.expiresAt).getTime();
  if (!Number.isFinite(expires)) return null;
  return Math.max(0, Math.round((expires - (now + skew)) / 1000));
};

const clockText = (seconds) => {
  if (seconds === null) return "";
  const safe = Math.max(0, seconds);
  return `${String(Math.floor(safe / 60)).padStart(2, "0")}:${String(safe % 60).padStart(2, "0")}`;
};

/* One second tick for every countdown on screen. It is a local clock aligned
   to server timestamps, not a server poll. */
function useTick() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/* Message times come from the stored `created_at`, never from when the
   dashboard loaded, and are rendered in the business's configured timezone. */
const makeTimeFormats = (timezone) => {
  let zone = timezone || "UTC";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone }).format(new Date());
  } catch {
    zone = "UTC";
  }
  return {
    zone,
    time: new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: zone }),
    day: new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: zone }),
    dayMonth: new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", timeZone: zone }),
    full: new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: zone }),
    fullWithSeconds: new Intl.DateTimeFormat("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      timeZone: zone,
    }),
  };
};

const initial = (value) => String(value || "V").trim().charAt(0).toUpperCase();

const STATUS_LABEL = {
  ai_active: "AI active",
  human_requested: "Waiting for human",
  human_active: "Human active",
  resolved: "Resolved",
};

const statusText = (item) => {
  if (item.status === "resolved") {
    return item.resolvedBy === "customer" ? "Customer ended conversation" : "Conversation resolved";
  }
  if (item.status === "human_requested" && item.expiredAt) return "Missed — waiting";
  return STATUS_LABEL[item.status] || item.status;
};

export default function LiveChat({ initialConversationId = "", onNavigate, staffMode = false }) {
  const [list, setList] = useState([]);
  const [counts, setCounts] = useState({});
  const [skew, setSkew] = useState(0);
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState(initialConversationId);
  const [detail, setDetail] = useState(null);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [mobileView, setMobileView] = useState(initialConversationId ? "thread" : "list");
  const [live, setLive] = useState("connecting");
  const [timezone, setTimezone] = useState("UTC");
  const [loading, setLoading] = useState(false);
  /* Permissions come from the server; the controls below are only a mirror of
     what the API will allow. */
  const [access, setAccess] = useState({
    role: "owner",
    permissions: { canViewAllQueue: true, canResolve: true, canAssign: true },
  });
  const [team, setTeam] = useState([]);
  const transcriptRef = useRef(null);
  const sourceRef = useRef(null);
  /* The live-update handlers are registered once, so they read the latest
     loadList/open through this ref instead of a stale closure. The ref is
     filled after those callbacks exist — reading them here in the render
     body would throw before their declarations are initialised. */
  const refreshRef = useRef({ loadList: null, open: null });
  const openedRef = useRef("");

  const loadList = useCallback(
    async (next = {}) => {
      const params = new URLSearchParams();
      params.set("filter", next.filter ?? filter);
      if ((next.query ?? query).trim()) params.set("q", (next.query ?? query).trim());
      const [data, summary] = await Promise.all([
        api(`/live/conversations?${params.toString()}`),
        api("/live/summary"),
      ]);
      setList(data.conversations);
      setCounts(summary.counts);
      if (summary.timezone) setTimezone(summary.timezone);
      /* Align the countdowns to the server clock once per refresh. */
      const serverTime = summary.serverNow || data.serverNow;
      if (serverTime) setSkew(new Date(serverTime).getTime() - Date.now());
    },
    [filter, query]
  );

  const openConversation = useCallback(async (id) => {
    if (!id) return;
    setSelectedId(id);
    setMobileView("thread");
    setError("");
    setLoading(true);
    try {
      const data = await api(`/live/conversations/${id}`);
      setDetail(data);
    } catch (err) {
      /* A deleted or foreign id must not leave another thread's messages on
         screen: clear the detail and say what happened. */
      setDetail(null);
      setError(
        err.status === 404
          ? "That conversation is no longer available. It may have been deleted or belong to another account."
          : err.message
      );
    } finally {
      setLoading(false);
    }
  }, []);

  /* Selecting a thread also puts it in the URL, so a refresh or a trip to
     another dashboard tab keeps the same conversation open. */
  const selectConversation = useCallback(
    (id) => {
      openedRef.current = id;
      openConversation(id);
      if (onNavigate) onNavigate({ tab: "live", conversation: id });
    },
    [openConversation, onNavigate]
  );

  useEffect(() => {
    refreshRef.current = { loadList, open: openConversation };
  }, [loadList, openConversation]);

  useEffect(() => {
    api("/staff/me")
      .then(async (data) => {
        setAccess({ role: data.role, permissions: data.permissions || {} });
        if (data.permissions?.canAssign) {
          const list = data.role === "owner" ? data.staff || [] : (await api("/staff/assignable")).staff || [];
          setTeam(list.filter((member) => member.status === "active"));
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadList({ filter: "all", query: "" }).catch((err) => setError(err.message));
    api("/live/summary")
      .then((data) => {
        setCounts(data.counts);
        if (data.timezone) setTimezone(data.timezone);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!initialConversationId) return;
    /* Deep links (email, notification, refresh) open the thread once; the
       click handler already opened it in the same tab. */
    if (openedRef.current === initialConversationId) return;
    openedRef.current = initialConversationId;
    openConversation(initialConversationId);
  }, [initialConversationId, openConversation]);

  /* Live updates: one SSE connection per dashboard tab. The poll below is only
     a safety net for networks that drop a long-lived connection. */
  useEffect(() => {
    let closed = false;
    const connect = () => {
      if (closed) return;
      const source = new EventSource("/api/live/stream");
      sourceRef.current = source;
      source.addEventListener("ready", () => setLive("live"));
      source.addEventListener("message", (event) => {
        let payload = {};
        try {
          payload = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!payload?.message) return;
        setList((current) =>
          current.map((item) =>
            item.id === payload.conversationId
              ? { ...item, lastMessage: payload.message.content, updatedAt: payload.message.createdAt, unread: item.unread + (payload.message.role === "user" ? 1 : 0) }
              : item
          )
        );
        setDetail((current) => {
          if (!current || current.conversation.id !== payload.conversationId) return current;
          if (current.messages.some((message) => message.id === payload.message.id)) return current;
          return { ...current, messages: [...current.messages, payload.message] };
        });
        refreshRef.current.loadList()?.catch(() => {});
      });
      source.addEventListener("conversation", () => {
        refreshRef.current.loadList()?.catch(() => {});
        setDetail((current) => {
          if (current?.conversation?.id) refreshRef.current.open(current.conversation.id);
          return current;
        });
      });
      source.addEventListener("notification", () => {
        api("/live/summary")
          .then((data) => setCounts(data.counts))
          .catch(() => {});
        refreshRef.current.loadList()?.catch(() => {});
        /* The notification badge and the staff notification panel refresh from
           the same scoped endpoint when an event arrives for this account. */
        window.dispatchEvent(new CustomEvent("sbd:notifications"));
      });
      source.onerror = () => {
        setLive("reconnecting");
        source.close();
        if (!closed) setTimeout(connect, 3000);
      };
    };
    connect();

    const fallback = setInterval(() => {
      refreshRef.current.loadList()?.catch(() => {});
      setDetail((current) => {
        if (current?.conversation?.id) refreshRef.current.open(current.conversation.id);
        return current;
      });
    }, 20000);

    return () => {
      closed = true;
      sourceRef.current?.close();
      clearInterval(fallback);
    };
  }, []);

  useEffect(() => {
    if (transcriptRef.current) transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
  }, [detail?.messages?.length, selectedId]);

  const conversation = detail?.conversation;
  const status = conversation?.status || "";
  const formats = useMemo(() => makeTimeFormats(timezone), [timezone]);
  /* Older accepts wrote the same "team joined" system line more than once.
     Collapse identical system lines here, and use timestamps from the stored
     message for every row. */
  const messages = useMemo(() => {
    const seen = new Set();
    return (detail?.messages || []).filter((message) => {
      if (message.author !== "system") return true;
      const key = `system:${message.content}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [detail?.messages]);

  const messageWhen = (value) => {
    if (!value) return "";
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "";
    const key = formats.day.format(date);
    const clock = formats.time.format(date);
    if (key === formats.day.format(new Date())) return `Today, ${clock}`;
    if (key === formats.day.format(new Date(Date.now() - 86400000))) return `Yesterday, ${clock}`;
    return `${formats.full.format(date)}, ${clock}`;
  };

  const shortWhen = (value) => {
    if (!value) return "";
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "";
    return formats.day.format(date) === formats.day.format(new Date())
      ? formats.time.format(date)
      : formats.dayMonth.format(date);
  };
  const now = useTick();
  const countdown = remainingFor(
    conversation
      ? { expiresAt: conversation.support?.expiresAt || conversation.expiresAt }
      : null,
    now,
    skew
  );
  const waiting = status === "human_requested";
  const missed =
    waiting &&
    Boolean(conversation?.support?.expired || conversation?.expiredAt || countdown === 0);

  const visible = useMemo(() => list, [list]);

  async function act(action, success) {
    if (!conversation) return;
    setBusy(action);
    setError("");
    setNotice("");
    try {
      const result = await api(`/live/conversations/${conversation.id}/${action}`, { method: "POST" });
      setNotice(result.message || success || "");
      await openConversation(conversation.id);
      await loadList();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function accept() {
    if (!conversation) return;
    setBusy("accept");
    setError("");
    setNotice("");
    try {
      const result = await api(`/live/conversations/${conversation.id}/accept`, { method: "POST" });
      setNotice(result.message || "Request accepted.");
      await openConversation(conversation.id);
      await loadList();
    } catch (err) {
      setError(err.message);
      /* Another operator won the race: show the truth, not a second accept. */
      await openConversation(conversation.id).catch(() => {});
      await loadList().catch(() => {});
    } finally {
      setBusy("");
    }
  }

  async function assign(staffId) {
    if (!conversation) return;
    setBusy("assign");
    setError("");
    setNotice("");
    try {
      const result = await api(`/live/conversations/${conversation.id}/assign`, {
        method: "POST",
        body: { staffId: staffId || null },
      });
      setNotice(result.message || "Conversation assigned.");
      await openConversation(conversation.id);
      await loadList();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function send(event) {
    event.preventDefault();
    const text = reply.trim();
    if (!text || !conversation) return;
    const clientId = `dash-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const optimistic = {
      id: `pending-${clientId}`,
      role: "assistant",
      author: "team",
      content: text,
      status: "sending",
      createdAt: new Date().toISOString(),
    };
    setDetail((current) =>
      current ? { ...current, messages: [...current.messages, optimistic] } : current
    );
    setReply("");
    setBusy("send");
    setError("");
    try {
      const result = await api(`/live/conversations/${conversation.id}/messages`, {
        method: "POST",
        body: { message: text, clientId },
      });
      setDetail((current) => {
        if (!current) return current;
        const withoutPending = current.messages.filter((message) => message.id !== optimistic.id);
        if (withoutPending.some((message) => message.id === result.message.id)) {
          return { ...current, messages: withoutPending };
        }
        return {
          ...current,
          messages: [...withoutPending, result.message],
          conversation: result.conversation || current.conversation,
        };
      });
      await loadList();
    } catch (err) {
      setDetail((current) =>
        current
          ? {
              ...current,
              messages: current.messages.map((message) =>
                message.id === optimistic.id ? { ...message, status: "failed" } : message
              ),
            }
          : current
      );
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  const authorLabel = (message) => {
    if (message.author === "system") return "System";
    if (message.author === "team") return "You (team)";
    if (message.role === "user") return conversation?.visitor?.name || "Visitor";
    return detail?.conversation?.assistantName || "AI assistant";
  };

  return (
    <div className={`live-shell live-shell--${mobileView}`}>
      {error ? <div className="form-alert form-alert--error live-alert">{error}</div> : null}
      {notice ? <div className="form-alert form-alert--ok live-alert">{notice}</div> : null}

      <aside className="live-rail" aria-label="Conversation filters">
        <div className="live-rail-head">
          <h2>Live chat</h2>
          <span className={`live-dot live-dot--${live}`} title={live === "live" ? "Real-time connected" : "Reconnecting"}>
            {live === "live" ? "Live" : "…"}
          </span>
        </div>
        <nav className="live-filters">
          {FILTERS.map((item) => (
            <button
              key={item.key}
              type="button"
              className={filter === item.key ? "is-active" : ""}
              onClick={() => {
                setFilter(item.key);
                loadList({ filter: item.key }).catch((err) => setError(err.message));
              }}
            >
              <span>{item.label}</span>
              <b>{counts[item.key] ?? 0}</b>
            </button>
          ))}
        </nav>
        <p className="panel-note live-rail-note">
          Visitors can ask for a person from your website widget. Taking over pauses the AI for that chat only.
        </p>
        {staffMode ? null : (
          <button type="button" className="panel-link" onClick={() => onNavigate?.({ tab: "notifications" })}>
            Notification settings
          </button>
        )}
      </aside>

      <section className="live-list" aria-label="Conversations">
        <div className="live-search">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              loadList().catch((err) => setError(err.message));
            }}
          >
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search visitors or messages"
              aria-label="Search conversations"
            />
            <button type="submit" className="btn btn--ghost btn--sm">
              Search
            </button>
          </form>
        </div>

        {visible.length ? (
          <ul className="live-threads">
            {visible.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className={selectedId === item.id ? "is-active" : ""}
                  onClick={() => selectConversation(item.id)}
                >
                  <span className={`live-avatar live-avatar--${item.status}`}>
                    {initial(item.visitorName)}
                  </span>
                  <span className="live-thread-body">
                    <span className="live-thread-top">
                      <strong>{item.visitorName || item.title || "Website visitor"}</strong>
                      <time dateTime={item.updatedAt || undefined}>{shortWhen(item.updatedAt)}</time>
                    </span>
                    <span className="live-thread-preview">{item.lastMessage || "No messages yet"}</span>
                    <span className="live-thread-meta">
                      <span className={`live-status live-status--${item.status}`}>
                        {statusText(item)}
                      </span>
                      {item.status === "human_requested" ? (
                        <span className={`live-count${item.expiredAt ? " is-expired" : ""}`}>
                          {item.expiredAt
                            ? "time elapsed"
                            : clockText(remainingFor(item, now, skew))}
                        </span>
                      ) : null}
                      <span>{item.assistantName}</span>
                      {item.unread ? <span className="live-unread">{item.unread}</span> : null}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="empty">No conversations match this view yet.</div>
        )}
      </section>

      <section className="live-thread" aria-label="Conversation">
        {conversation ? (
          <>
            <header className="live-thread-head">
              <button
                type="button"
                className="live-back"
                onClick={() => {
                  setMobileView("list");
                  /* Back to the list drops the open thread from the URL too. */
                  if (onNavigate) onNavigate({ tab: "live", conversation: "" });
                }}
                aria-label="Back to conversations"
              >
                ←
              </button>
              <div className="live-thread-who">
                <strong>{conversation.visitor?.name || conversation.title || "Website visitor"}</strong>
                <span>
                  {conversation.assistantName} · {statusText(conversation)}
                  {conversation.assignedOperator ? ` · ${conversation.assignedOperator.name}` : ""}
                  {waiting && countdown !== null
                    ? ` · expected ${conversation.support?.waitMinutes || conversation.waitMinutes || 5} min`
                    : ""}
                </span>
              </div>
              <div className="live-actions">
                {access.permissions.canAssign && status !== "resolved" ? (
                  <select
                    className="live-assign"
                    aria-label="Assign this conversation"
                    value={conversation.assignedStaffMemberId || ""}
                    disabled={Boolean(busy)}
                    onChange={(event) => assign(event.target.value)}
                  >
                    <option value="">Unassigned / waiting queue</option>
                    {team.map((member) => (
                      <option key={member.id} value={member.id}>
                        {member.fullName || member.email}
                      </option>
                    ))}
                  </select>
                ) : null}
                {status === "resolved" ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={Boolean(busy)}
                    onClick={() => act("reopen", "Conversation reopened.")}
                  >
                    Reopen
                  </button>
                ) : (
                  <>
                    {waiting ? (
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        disabled={Boolean(busy)}
                        onClick={accept}
                      >
                        {busy === "accept" ? "Accepting…" : "Accept Request"}
                      </button>
                    ) : status !== "human_active" ? (
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        disabled={Boolean(busy)}
                        onClick={() => act("takeover", "You have taken over this chat.")}
                      >
                        {busy === "takeover" ? "Taking over…" : "Take Over Chat"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        disabled={Boolean(busy)}
                        onClick={() => act("return", "The AI assistant is handling this chat again.")}
                      >
                        Return to AI
                      </button>
                    )}
                    {access.permissions.canResolve ? (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        disabled={Boolean(busy)}
                        onClick={() => act("resolve", "Conversation marked as resolved.")}
                      >
                        Mark Resolved
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            </header>

            {waiting || missed ? (
              <div className={`live-queue-banner${missed ? " is-missed" : ""}`}>
                <div>
                  <strong>
                    {missed
                      ? "Expected connection time elapsed — no one has joined yet"
                      : "Waiting for a human operator"}
                  </strong>
                  <span>
                    Requested {shortWhen(conversation.requestedAt)}
                    {conversation.support?.waitMinutes || conversation.waitMinutes
                      ? ` · expected within ${conversation.support?.waitMinutes || conversation.waitMinutes} min`
                      : ""}
                    {!missed && countdown !== null ? ` · ${clockText(countdown)} remaining` : ""}
                  </span>
                </div>
                {missed ? (
                  <span className="live-count is-expired">time elapsed</span>
                ) : (
                  <span className="live-count">{clockText(countdown)}</span>
                )}
              </div>
            ) : null}

            {conversation.visitor?.email ||
            conversation.visitor?.phone ||
            conversation.visitor?.service ||
            conversation.contact ||
            detail?.lead ? (
              <div className="live-visitor-strip">
                {conversation.visitor.email || conversation.contact?.email ? (
                  <span>✉ {conversation.visitor.email || conversation.contact.email}</span>
                ) : null}
                {conversation.visitor.phone || conversation.contact?.phone ? (
                  <span>☎ {conversation.visitor.phone || conversation.contact.phone}</span>
                ) : null}
                {conversation.visitor.service ? <span>Needs: {conversation.visitor.service}</span> : null}
                {conversation.contact?.name ? <span>Name: {conversation.contact.name}</span> : null}
                {conversation.contact?.message ? (
                  <span className="live-visitor-msg">“{conversation.contact.message}”</span>
                ) : null}
                {conversation.contactedAt ? (
                  <span>Details left {shortWhen(conversation.contactedAt)}</span>
                ) : null}
                {detail.lead?.source ? <span>Source: {detail.lead.source}</span> : null}
              </div>
            ) : null}

            <div className="live-transcript" ref={transcriptRef}>
              {messages.length ? (
                messages.map((message) => (
                  <div
                    key={message.id}
                    className={`live-msg live-msg--${
                      message.author === "system"
                        ? "system"
                        : message.author === "team"
                          ? "team"
                          : message.role === "user"
                            ? "visitor"
                            : "ai"
                    }`}
                  >
                    <span className="live-msg-who">
                      {authorLabel(message)}
                      {message.createdAt ? (
                        <time
                          className="live-msg-time"
                          dateTime={message.createdAt}
                          title={`${formats.fullWithSeconds.format(new Date(message.createdAt))} (${formats.zone})`}
                        >
                          {messageWhen(message.createdAt)}
                        </time>
                      ) : null}
                      {message.status === "sending" ? " · sending…" : ""}
                      {message.status === "failed" ? " · not sent" : ""}
                    </span>
                    <p>{message.content}</p>
                  </div>
                ))
              ) : (
                <div className="empty">No messages in this conversation yet.</div>
              )}
            </div>

            {status === "resolved" ? (
              <p className="panel-note live-composer-note">
                {conversation.resolvedBy === "customer"
                  ? "Conversation ended by the customer. The widget shows the same status and the full history is kept."
                  : "Conversation resolved. The customer's widget shows the same status and the full history is kept."}{" "}
                Reopen it to reply.
              </p>
            ) : status === "human_active" ? (
              <form className="live-composer" onSubmit={send}>
                <input
                  value={reply}
                  onChange={(event) => setReply(event.target.value)}
                  placeholder="Reply to the visitor as your team…"
                  aria-label="Reply to visitor"
                  maxLength={4000}
                />
                <button className="btn btn--primary btn--sm" type="submit" disabled={busy === "send" || !reply.trim()}>
                  {busy === "send" ? "Sending…" : "Send"}
                </button>
              </form>
            ) : (
              <div className="live-takeover-prompt">
                <p>
                  {waiting
                    ? "This visitor asked for a person and the AI is paused. Accept the request to join the chat and reply."
                    : "The AI assistant is answering this chat. Take it over to reply yourself."}
                </p>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={Boolean(busy)}
                  onClick={waiting ? accept : () => act("takeover", "You have taken over this chat.")}
                >
                  {waiting
                    ? busy === "accept"
                      ? "Accepting…"
                      : "Accept Request"
                    : busy === "takeover"
                      ? "Taking over…"
                      : "Take Over Chat"}
                </button>
              </div>
            )}
          </>
        ) : loading ? (
          <div className="live-empty">
            <h3>Opening conversation…</h3>
            <p>Loading the full message history.</p>
          </div>
        ) : selectedId ? (
          <div className="live-empty">
            <h3>This conversation could not be opened</h3>
            <p>It may have been deleted, or it belongs to another account. Pick another conversation from the list.</p>
          </div>
        ) : (
          <div className="live-empty">
            <h3>Select a conversation</h3>
            <p>Read the full history, take over from the AI and reply to the visitor from here.</p>
          </div>
        )}
      </section>
    </div>
  );
}
