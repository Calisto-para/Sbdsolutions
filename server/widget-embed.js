/* SBD Solutions website chat widget.
   Install with one line:
   <script src="https://your-site/widget.js" data-assistant="PUBLIC_KEY" async></script>
   It renders its own markup and styles, so it cannot clash with the host page.

   Conversation state lives on the server. The browser keeps only a stable
   visitor id and the id of the conversation to reopen, so closing the widget,
   refreshing the page or opening a second tab restores the same chat instead of
   starting another one. Each message carries a client id, so a retried send is
   recognised by the server and never stored or answered twice. */
(function () {
  var script = document.currentScript;
  if (!script) return;
  var key = script.getAttribute("data-assistant");
  if (!key) return;

  var base = script.src ? new URL(script.src).origin : "";
  var conversationStore = "sbd-chat-open-" + key;
  var visitorStore = "sbd-visitor";
  var pingStore = "sbd-chat-updated-" + key;
  var memory = {};

  var open = false;
  var config = null;
  var paused = false;
  var polling = null;
  var attached = false;

  function readStore(name) {
    try {
      var value = window.localStorage.getItem(name);
      if (value !== null) return value;
    } catch (error) {
      /* fall through to the in-memory copy */
    }
    return Object.prototype.hasOwnProperty.call(memory, name) ? memory[name] : "";
  }

  function writeStore(name, value) {
    memory[name] = value || "";
    try {
      if (value) window.localStorage.setItem(name, value);
      else window.localStorage.removeItem(name);
    } catch (error) {
      /* private browsing — the session still works, it just cannot be restored */
    }
  }

  function newId() {
    try {
      if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    } catch (error) {
      /* older browser */
    }
    var bytes = [];
    for (var i = 0; i < 16; i += 1) bytes.push(Math.floor(Math.random() * 256));
    return (
      "v-" +
      Date.now().toString(36) +
      "-" +
      bytes
        .map(function (value) {
          return value.toString(16).padStart(2, "0");
        })
        .join("")
    );
  }

  /* One identity per browser, shared by every tab and kept across visits. It is
     what makes customer counting per person and conversation reuse possible. */
  var visitorId = readStore(visitorStore);
  if (!visitorId) {
    visitorId = newId();
    writeStore(visitorStore, visitorId);
  }

  /* Earlier versions kept the open conversation in sessionStorage. Adopt it
     once so a visitor chatting when the widget was updated keeps their chat. */
  function readLegacyConversation() {
    try {
      return window.sessionStorage.getItem("sbd-chat-" + key) || "";
    } catch (error) {
      return "";
    }
  }

  var state = {
    conversationId: readStore(conversationStore) || readLegacyConversation(),
    status: "",
    takeover: false,
    messages: [],
    viewing: null,
    history: [],
    busy: false,
    pending: null,
    streamToken: "",
    stream: null,
    offline: false,
    awaitingHuman: false,
    support: null,
    clockSkew: 0,
    waitTimer: null,
    supportChecked: 0,
  };

  function textColor(hex) {
    var value = String(hex || "").replace("#", "");
    if (value.length !== 6) return "#ffffff";
    var r = parseInt(value.substr(0, 2), 16);
    var g = parseInt(value.substr(2, 2), 16);
    var b = parseInt(value.substr(4, 2), 16);
    return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? "#0b1f3a" : "#ffffff";
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  var style = el("style");
  style.textContent = [
    ".sbdw-root{position:fixed;bottom:20px;z-index:2147483000;font-family:Segoe UI,system-ui,-apple-system,sans-serif;font-size:15px;line-height:1.45}",
    ".sbdw-root--right{right:20px}.sbdw-root--left{left:20px}",
    ".sbdw-bubble{width:56px;height:56px;border-radius:50%;border:0;cursor:pointer;box-shadow:0 10px 24px rgba(11,31,58,.24);display:flex;align-items:center;justify-content:center;transition:transform .15s ease}",
    ".sbdw-bubble:hover{transform:scale(1.05)}",
    ".sbdw-bubble svg{width:26px;height:26px}",
    /* The panel keeps a comfortable chat height, but the waiting card sits
       inside the same column: it must never be pushed below the panel edge
       (where it was clipped) on a laptop or a phone. */
    ".sbdw-panel{position:absolute;bottom:72px;width:340px;max-width:calc(100vw - 32px);height:min(600px,calc(100vh - 110px));background:#fff;border-radius:16px;box-shadow:0 18px 48px rgba(11,31,58,.22);display:flex;flex-direction:column;overflow:hidden;transition:height .2s ease}",
    ".sbdw-root--right .sbdw-panel{right:0}.sbdw-root--left .sbdw-panel{left:0}",
    ".sbdw-head{padding:12px 14px;display:flex;align-items:center;justify-content:space-between;gap:10px}",
    ".sbdw-title{font-weight:600;font-size:15px;margin:0}",
    ".sbdw-sub{font-size:12px;opacity:.8;display:block}",
    ".sbdw-close{background:transparent;border:0;color:inherit;font-size:20px;line-height:1;cursor:pointer;padding:2px 6px}",
    ".sbdw-tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 12px;border-bottom:1px solid #e6eefb;background:#fff}",
    ".sbdw-tool{border:1px solid #cfdcf3;background:#fff;border-radius:999px;padding:5px 11px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;color:#0b5cff}",
    ".sbdw-tool:hover{background:#f2f7ff}",
    ".sbdw-tool[disabled]{opacity:.55;cursor:not-allowed}",
    ".sbdw-tool--primary{color:#fff;border-color:transparent}",
    ".sbdw-history{display:none;flex-direction:column;gap:6px;padding:10px 12px;background:#fbfdff;border-bottom:1px solid #e6eefb;max-height:200px;overflow-y:auto;flex:0 0 auto}",
    ".sbdw-history.is-open{display:flex}",
    ".sbdw-history-title{font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#5a6c88}",
    ".sbdw-history-item{text-align:left;border:1px solid #e3ebfa;background:#fff;border-radius:9px;padding:7px 9px;font:inherit;font-size:12px;cursor:pointer;color:#0b1f3a}",
    ".sbdw-history-item:hover{border-color:#b9cdf0;background:#f5f9ff}",
    ".sbdw-history-item span{display:block;color:#5a6c88;font-size:11px}",
    ".sbdw-log{flex:1 1 auto;min-height:0;overflow-y:auto;padding:14px;background:#f5f8ff;display:flex;flex-direction:column;gap:10px;transition:flex .2s ease}",
    ".sbdw-panel.is-history-view .sbdw-log{padding-top:10px}",
    ".sbdw-panel.is-history-view .sbdw-history{max-height:100px;overflow-y:auto}",
    ".sbdw-msg{max-width:85%;padding:9px 12px;border-radius:12px;white-space:pre-wrap;word-wrap:break-word}",
    ".sbdw-msg--ai{background:#fff;color:#0b1f3a;border:1px solid #e3ebfa;align-self:flex-start}",
    ".sbdw-msg--visitor{background:#0b5cff;color:#fff;align-self:flex-end}",
    ".sbdw-msg--team{background:#0b1f3a;color:#fff;align-self:flex-start}",
    ".sbdw-typing{display:inline-flex;align-items:center;gap:4px;min-height:18px}",
    ".sbdw-typing span{width:6px;height:6px;border-radius:50%;background:#7c8aa3;animation:sbdw-typing 1.2s infinite ease-in-out}",
    ".sbdw-typing span:nth-child(2){animation-delay:.15s}.sbdw-typing span:nth-child(3){animation-delay:.3s}",
    "@keyframes sbdw-typing{0%,80%,100%{transform:translateY(0);opacity:.45}40%{transform:translateY(-4px);opacity:1}}",
    ".sbdw-note{font-size:12px;color:#40506b;align-self:center;text-align:center}",
    /* One status banner at the top of the transcript. It is derived from the
       server status, not appended as a new message, so refreshes and team
       replies can never stack a second copy under the conversation. */
    ".sbdw-banner{align-self:stretch;border-radius:10px;padding:8px 10px;font-size:12px;font-weight:600;text-align:center;line-height:1.4}",
    ".sbdw-banner--team{background:#e8eefc;border:1px solid #b9cdf0;color:#0b1f3a}",
    ".sbdw-banner--resolved{background:#eef8ef;border:1px solid #bfe3bf;color:#14532d}",
    ".sbdw-new{align-self:center;border:0;border-radius:9px;padding:8px 12px;font:inherit;font-size:12px;font-weight:700;cursor:pointer;background:#0b5cff;color:#fff}",
    ".sbdw-msg--system{align-self:stretch;background:#eef4ff;border:1px dashed #b9cdf0;color:#40506b;font-size:12px;max-width:100%;border-radius:9px;padding:8px 10px}",
    ".sbdw-offline{display:none;flex-direction:column;gap:8px;padding:10px 12px;border-top:1px solid #e6eefb;background:#fffaf0}",
    ".sbdw-offline.is-open{display:flex}",
    ".sbdw-offline strong{font-size:13px;color:#0b1f3a}",
    ".sbdw-offline span{font-size:12px;color:#5a6c88}",
    ".sbdw-offline input,.sbdw-offline textarea{border:1px solid #cfdcf3;border-radius:8px;padding:7px 9px;font:inherit;resize:vertical}",
    ".sbdw-offline button{border:0;border-radius:8px;padding:8px;font:inherit;font-weight:600;cursor:pointer}",
    ".sbdw-wait{display:none;flex-direction:column;gap:6px;padding:12px;border-top:1px solid #e6eefb;background:#f2f7ff;flex:0 0 auto;min-height:0;max-height:calc(100% - 168px);overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}",
    ".sbdw-wait.is-open{display:flex}",
    ".sbdw-wait h4{margin:0;font-size:14px;color:#0b1f3a}",
    ".sbdw-wait p{margin:0;font-size:12px;color:#40506b}",
    ".sbdw-wait-label{margin:0;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#5a6c88;text-align:center}",
    ".sbdw-count{font-variant-numeric:tabular-nums;font-size:30px;font-weight:700;letter-spacing:.04em;color:#0b5cff;text-align:center;padding:0 0 2px;line-height:1.2}",
    ".sbdw-wait form{display:flex;flex-direction:column;gap:6px}",
    ".sbdw-wait input,.sbdw-wait textarea{border:1px solid #cfdcf3;border-radius:8px;padding:7px 9px;font:inherit;resize:vertical;background:#fff}",
    ".sbdw-wait button{border:0;border-radius:8px;padding:9px;font:inherit;font-weight:600;cursor:pointer;background:#0b5cff;color:#fff}",
    ".sbdw-wait .sbdw-wait-link{background:none;color:#0b5cff;text-decoration:underline;font-weight:600;padding:2px}",
    ".sbdw-tool--human{border-color:#0b5cff}",
    ".sbdw-retry{display:flex;gap:8px;align-items:center;justify-content:center;flex-wrap:wrap;background:#fff4f2;border:1px solid #f5c9c2;border-radius:9px;padding:8px 10px;align-self:stretch;font-size:12px;color:#8a2c1d}",
    ".sbdw-retry button{border:0;border-radius:7px;padding:5px 10px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;background:#0b5cff;color:#fff}",
    ".sbdw-form{display:flex;gap:8px;padding:10px 12px;border-top:1px solid #e6eefb;background:#fff}",
    ".sbdw-input{flex:1;border:1px solid #cfdcf3;border-radius:10px;padding:9px 11px;font:inherit;min-width:0}",
    ".sbdw-input[disabled]{background:#f4f7fc;color:#7c8aa3}",
    ".sbdw-send{border:0;border-radius:10px;padding:9px 14px;font:inherit;font-weight:600;cursor:pointer}",
    ".sbdw-send[disabled]{opacity:.6;cursor:not-allowed}",
    ".sbdw-foot{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 12px;border-top:1px solid #eef3fc;background:#fff;font-size:11px;color:#5a6c88;flex-wrap:wrap}",
    ".sbdw-link{background:none;border:0;color:#0b5cff;font:inherit;cursor:pointer;padding:0;text-decoration:underline}",
    ".sbdw-details{display:none;gap:6px;flex-direction:column;padding:10px 12px;border-top:1px solid #e6eefb;background:#fbfdff}",
    ".sbdw-details.is-open{display:flex}",
    ".sbdw-details input{border:1px solid #cfdcf3;border-radius:8px;padding:7px 9px;font:inherit}",
    ".sbdw-details button{border:0;border-radius:8px;padding:8px;font:inherit;font-weight:600;cursor:pointer}",
    ".sbdw-status{font-size:12px;color:#b42318;padding:0 14px 8px}",
    ".sbdw-actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap}",
    /* Dark theme. The visitor's stored choice sets data-theme on the host page,
       so the chat follows the same palette as the site. */
    "[data-theme=dark] .sbdw-panel{background:#0e2138;box-shadow:0 18px 48px rgba(0,0,0,.55)}",
    "[data-theme=dark] .sbdw-tools,[data-theme=dark] .sbdw-form,[data-theme=dark] .sbdw-foot,[data-theme=dark] .sbdw-history,[data-theme=dark] .sbdw-details{background:#0e2138;border-color:#1e3a5c}",
    "[data-theme=dark] .sbdw-tool{background:#122a47;border-color:#2b4b74;color:#9dbcff}",
    "[data-theme=dark] .sbdw-tool:hover{background:#17304f}",
    "[data-theme=dark] .sbdw-history-title,[data-theme=dark] .sbdw-history-item span,[data-theme=dark] .sbdw-foot,[data-theme=dark] .sbdw-note,[data-theme=dark] .sbdw-offline span,[data-theme=dark] .sbdw-wait p,[data-theme=dark] .sbdw-wait-label{color:#a9bcd6}",
    "[data-theme=dark] .sbdw-history-item{background:#122a47;border-color:#2b4b74;color:#e6eefb}",
    "[data-theme=dark] .sbdw-history-item:hover{background:#17304f;border-color:#3d628f}",
    "[data-theme=dark] .sbdw-log{background:#0b1d33}",
    "[data-theme=dark] .sbdw-msg--ai{background:#132a4a;color:#dbe6f5;border-color:#1e3a5c}",
    "[data-theme=dark] .sbdw-msg--visitor{background:#2f6bff;color:#fff}",
    "[data-theme=dark] .sbdw-msg--team{background:#1c3a63;color:#e6eefb}",
    "[data-theme=dark] .sbdw-banner--team{background:#10264a;border-color:#2b4b74;color:#c9dcff}",
    "[data-theme=dark] .sbdw-banner--resolved{background:#0d2a21;border-color:#1d5c44;color:#96e7bd}",
    "[data-theme=dark] .sbdw-msg--system{background:#132a4a;border-color:#3d628f;color:#b7c7dd}",
    "[data-theme=dark] .sbdw-offline,[data-theme=dark] .sbdw-wait{background:#102640;border-color:#1e3a5c}",
    "[data-theme=dark] .sbdw-offline strong,[data-theme=dark] .sbdw-wait h4{color:#eef4fd}",
    "[data-theme=dark] .sbdw-offline input,[data-theme=dark] .sbdw-offline textarea,[data-theme=dark] .sbdw-wait input,[data-theme=dark] .sbdw-wait textarea,[data-theme=dark] .sbdw-details input,[data-theme=dark] .sbdw-input{background:#0a1a30;border-color:#2b4b74;color:#e6eefb}",
    "[data-theme=dark] .sbdw-input[disabled]{background:#0b1d33;color:#8ba0bd}",
    "[data-theme=dark] .sbdw-retry{background:#2a1416;border-color:#6b2c30;color:#ffb4ae}",
    "[data-theme=dark] .sbdw-count{color:#9dbcff}",
  ].join("");

  var root = el("div", "sbdw-root sbdw-root--right");
  var bubble = el("button", "sbdw-bubble");
  bubble.type = "button";
  bubble.setAttribute("aria-label", "Open chat");
  bubble.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a8 8 0 0 1-8 8H7l-4 3 1.4-4.2A8 8 0 1 1 21 12Z"/></svg>';

  var panel = el("section", "sbdw-panel");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Chat with us");
  panel.style.display = "none";

  var head = el("div", "sbdw-head");
  var headText = el("div");
  var title = el("p", "sbdw-title");
  var subtitle = el("span", "sbdw-sub");
  headText.appendChild(title);
  headText.appendChild(subtitle);
  var close = el("button", "sbdw-close", "×");
  close.type = "button";
  close.setAttribute("aria-label", "Close chat");
  head.appendChild(headText);
  head.appendChild(close);

  var tools = el("div", "sbdw-tools");
  var newChatButton = el("button", "sbdw-tool", "New chat");
  newChatButton.type = "button";
  var endChatButton = el("button", "sbdw-tool", "End chat");
  endChatButton.type = "button";
  var historyButton = el("button", "sbdw-tool", "Previous chats");
  historyButton.type = "button";
  historyButton.style.display = "none";
  /* Reading an earlier conversation is a read-only detour. This button is the
     explicit way back to the live chat, so the open conversation is never
     left behind (and never ended just to escape the history view). */
  var backButton = el("button", "sbdw-tool", "← Back to chat");
  backButton.type = "button";
  backButton.style.display = "none";
  var humanButton = el("button", "sbdw-tool sbdw-tool--human", "Talk to a Human");
  humanButton.type = "button";
  tools.appendChild(newChatButton);
  tools.appendChild(humanButton);
  tools.appendChild(endChatButton);
  tools.appendChild(historyButton);
  tools.appendChild(backButton);

  var historyBox = el("div", "sbdw-history");
  /* The list is hidden by default, so the button has to open it: without this
     handler "Previous chats" counted the chats and then did nothing. */
  historyButton.setAttribute("aria-expanded", "false");
  historyButton.addEventListener("click", function () {
    var isOpen = historyBox.className.indexOf("is-open") >= 0;
    historyBox.className = isOpen ? "sbdw-history" : "sbdw-history is-open";
    historyButton.setAttribute("aria-expanded", isOpen ? "false" : "true");
  });
  var log = el("div", "sbdw-log");
  var status = el("div", "sbdw-status");

  var form = el("form", "sbdw-form");
  var input = el("input", "sbdw-input");
  input.placeholder = "Type your message…";
  input.setAttribute("aria-label", "Message");
  input.maxLength = 2000;
  var send = el("button", "sbdw-send", "Send");
  send.type = "submit";
  form.appendChild(input);
  form.appendChild(send);

  /* A real form: the browser only fires submit on <form>, so the panel being a
     div meant "Send my details" silently did nothing. */
  var details = el("form", "sbdw-details");
  var dName = el("input");
  dName.placeholder = "Your name";
  var dEmail = el("input");
  dEmail.placeholder = "Email address";
  dEmail.type = "email";
  var dPhone = el("input");
  dPhone.placeholder = "Phone number";
  var dService = el("input");
  dService.placeholder = "What do you need?";
  var dSend = el("button", "", "Send my details");
  dSend.type = "submit";
  [dName, dEmail, dPhone, dService, dSend].forEach(function (node) {
    details.appendChild(node);
  });

  /* Offline human support: the visitor leaves contact details and a message. */
  var offlineBox = el("form", "sbdw-offline");
  var oTitle = el("strong", "", "Our team is currently unavailable.");
  var oNote = el("span", "", "Please leave your contact details and we will get back to you.");
  var oName = el("input");
  oName.placeholder = "Your name";
  var oEmail = el("input");
  oEmail.placeholder = "Email address";
  oEmail.type = "email";
  var oPhone = el("input");
  oPhone.placeholder = "Phone number";
  var oMessage = el("textarea");
  oMessage.rows = 2;
  oMessage.placeholder = "How can we help?";
  var oSend = el("button", "", "Send to the team");
  oSend.type = "submit";
  [oTitle, oNote, oName, oEmail, oPhone, oMessage, oSend].forEach(function (node) {
    offlineBox.appendChild(node);
  });

  var foot = el("div", "sbdw-foot");
  var actions = el("div", "sbdw-actions");
  var detailsLink = el("button", "sbdw-link", "Leave my details");
  detailsLink.type = "button";
  actions.appendChild(detailsLink);
  var powered = el("span", "", "SBD Solutions");
  foot.appendChild(actions);
  foot.appendChild(powered);

  panel.appendChild(head);
  panel.appendChild(tools);
  panel.appendChild(historyBox);
  panel.appendChild(log);
  panel.appendChild(status);
  panel.appendChild(details);
  panel.appendChild(offlineBox);
  panel.appendChild(form);
  panel.appendChild(foot);
  root.appendChild(panel);
  root.appendChild(bubble);

  function setStatus(message) {
    status.textContent = message || "";
  }

  /* ---------- human support waiting screen ----------
     The deadline comes from the server once. The browser only ticks a local
     clock towards it, so refreshing, closing the widget or another tab can
     never restart or extend the wait, and the server is not polled every
     second. */

  var waitBox = el("div", "sbdw-wait");
  var wTitle = el("h4");
  var wText = el("p");
  var wLabel = el("p", "sbdw-wait-label", "Expected waiting time");
  var wCount = el("div", "sbdw-count");
  var wHint = el("p");
  var wForm = el("form");
  var wName = el("input");
  wName.placeholder = "Your name";
  var wEmail = el("input");
  wEmail.placeholder = "Email address";
  wEmail.type = "email";
  var wPhone = el("input");
  wPhone.placeholder = "Phone number";
  var wMessage = el("textarea");
  wMessage.rows = 2;
  wMessage.placeholder = "Message or description of the issue";
  var wSend = el("button", "", "Send my details");
  wSend.type = "submit";
  [wName, wEmail, wPhone, wMessage, wSend].forEach(function (node) {
    wForm.appendChild(node);
  });
  var wWait = el("button", "sbdw-wait-link", "Continue waiting");
  wWait.type = "button";
  [wTitle, wText, wLabel, wCount, wHint, wForm, wWait].forEach(function (node) {
    waitBox.appendChild(node);
  });
  /* The panel markup above is built first, so the waiting screen is inserted
     beside it rather than appended to an element that does not exist yet. */
  panel.insertBefore(waitBox, details);

  function formatClock(total) {
    var safe = Math.max(0, Math.round(total));
    var minutes = Math.floor(safe / 60);
    var seconds = safe % 60;
    return (minutes < 10 ? "0" : "") + minutes + ":" + (seconds < 10 ? "0" : "") + seconds;
  }

  function remainingSeconds() {
    if (!state.support || !state.support.expiresAt) return null;
    var expires = new Date(state.support.expiresAt).getTime();
    if (!isFinite(expires)) return null;
    return Math.max(0, Math.round((expires - (Date.now() + state.clockSkew)) / 1000));
  }

  function stopWaitTicker() {
    if (state.waitTimer) {
      clearInterval(state.waitTimer);
      state.waitTimer = null;
    }
  }

  function startWaitTicker() {
    stopWaitTicker();
    state.waitTimer = setInterval(function () {
      paintWait();
    }, 1000);
  }

  function applySupport(data, serverNow) {
    if (!data) return;
    var previous = state.support || {};
    state.support = {
      availability: data.availability || previous.availability || "available",
      waitMinutes:
        typeof data.waitMinutes === "number" ? data.waitMinutes : previous.waitMinutes || null,
      requestedAt: data.requestedAt || previous.requestedAt || null,
      expiresAt: data.expiresAt || previous.expiresAt || null,
      expired: Boolean(data.expired),
      contactRequired: Boolean(data.contactRequired),
      canWait: data.canWait !== false,
      contactSent: previous.contactSent || false,
    };
    if (serverNow) {
      state.clockSkew = new Date(serverNow).getTime() - Date.now();
    } else if (typeof data.remainingSeconds === "number" && data.expiresAt) {
      state.clockSkew =
        new Date(data.expiresAt).getTime() - data.remainingSeconds * 1000 - Date.now();
    }
    if (state.support.expired) stopWaitTicker();
    else startWaitTicker();
    paintWait();
  }

  function paintWait() {
    var active =
      !state.viewing &&
      Boolean(state.conversationId) &&
      state.status === "human_requested" &&
      !state.takeover;
    if (!active) {
      stopWaitTicker();
      waitBox.className = "sbdw-wait";
      return;
    }
    waitBox.className = "sbdw-wait is-open";
    var left = remainingSeconds();
    var expired =
      (state.support && state.support.expired) || (left !== null && left <= 0);

    if (state.support && state.support.contactSent) {
      wTitle.textContent = "Your details are with the team";
      wText.textContent = "Thank you — we will contact you using the details you left.";
      wLabel.style.display = "none";
      wCount.style.display = "none";
      wForm.style.display = "none";
      wHint.style.display = "none";
      wWait.style.display = "none";
      return;
    }

    if (!expired) {
      var minutes = state.support && state.support.waitMinutes;
      wTitle.textContent = "Your request has been received!";
      wText.textContent =
        "A member of our team is expected to join you within " +
        (minutes ? minutes + (minutes === 1 ? " minute" : " minutes") : "a few minutes") +
        ". Please keep this chat open while we connect you.";
      wLabel.style.display = "block";
      wCount.style.display = "block";
      wCount.textContent = left === null ? "--:--" : formatClock(left);
      wHint.style.display = "block";
      wHint.textContent =
        "This is the expected waiting time, not a guaranteed connection time.";
      wForm.style.display = "none";
      wWait.style.display = "none";
      return;
    }

    /* Expected time elapsed and nobody accepted: the request stays open (never
       silently resolved) and the visitor can wait or leave details. */
    var unavailable =
      state.support && state.support.availability === "unavailable";
    wTitle.textContent = unavailable
      ? "Our team is not available right now"
      : "Our team has not joined yet";
    wText.textContent = unavailable
      ? "We're sorry, but our team is not available to join you right now. Please leave your name and contact details, and our team will get back to you."
      : "We're sorry, but our team is not available to join you right now. Please leave your name and contact details, and our team will get back to you. You can also keep waiting in this chat.";
    wLabel.style.display = "none";
    wCount.style.display = "none";
    wHint.style.display = "none";
    wForm.style.display = "flex";
    wWait.style.display = state.support && state.support.canWait ? "inline-block" : "none";
  }

  function loadSupport() {
    if (!state.conversationId) return Promise.resolve();
    return fetch(
      base +
        "/api/widget/" +
        key +
        "/conversation/" +
        encodeURIComponent(state.conversationId) +
        "/support",
      { cache: "no-store" }
    )
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (data) {
        if (!data) return;
        state.status = data.status || state.status;
        state.takeover = Boolean(data.takeover);
        applySupport(data, data.serverNow);
        if (!state.takeover && state.status === "human_requested") startStream();
        render();
      })
      .catch(function () {});
  }

  function kindFor(message) {
    if (message.author === "system") return "system";
    if (message.author === "team") return "team";
    return message.role === "user" ? "visitor" : "ai";
  }

  function addMessage(message) {
    var node = el("div", "sbdw-msg sbdw-msg--" + kindFor(message), message.content);
    log.appendChild(node);
    return node;
  }

  function addNote(text, className) {
    log.appendChild(el("div", className || "sbdw-note", text));
  }

  function scroll() {
    log.scrollTop = log.scrollHeight;
  }

  function isEnded() {
    /* Only the server can end a conversation. Nothing in the browser sets this
       locally, so a failed request can never leave the chat looking finished. */
    return state.status === "resolved";
  }

  function isLocked() {
    return Boolean(state.viewing) || isEnded();
  }

  function paintControls() {
    /* While a previous conversation is on screen the only navigation is the
       way back. "New chat" is hidden on purpose: from a read-only history view
       it used to end the still-active conversation, which is exactly the bug
       this fix removes. */
    backButton.style.display = state.viewing ? "inline-flex" : "none";
    newChatButton.style.display = state.viewing ? "none" : "inline-flex";
    endChatButton.style.display =
      state.conversationId && !isEnded() && !state.viewing ? "inline-flex" : "none";
    /* Hidden while the request is already in the queue (including after a
       refresh), so a second click can never look like a new request. */
    humanButton.style.display =
      !isEnded() &&
      !state.viewing &&
      !state.awaitingHuman &&
      state.status !== "human_active" &&
      state.status !== "human_requested"
        ? "inline-flex"
        : "none";
    humanButton.disabled = state.busy;
    offlineBox.className = state.offline ? "sbdw-offline is-open" : "sbdw-offline";
    historyButton.style.display = state.history.length ? "inline-flex" : "none";
    historyButton.textContent = "Previous chats (" + state.history.length + ")";

    input.disabled = isLocked() || state.busy || paused;
    send.disabled = isLocked() || state.busy || paused;
    input.placeholder = paused
      ? "This assistant is temporarily unavailable"
      : state.viewing
        ? "Viewing a previous conversation"
        : isEnded()
          ? "This chat has ended — start a new chat"
          : "Type your message…";
    send.textContent = state.busy ? "Sending…" : "Send";
  }

  /* A "team joined" line is history written by the server. It is shown once as
     a top banner (below), so the transcript itself drops every copy, including
     duplicates written before this fix. Other system lines are shown once each. */
  function isJoinNotice(message) {
    if (!message) return false;
    /* A visitor can type these words themselves; only a stored team/system line
       is a status notice. Older builds wrote "A member of our team has joined
       this chat", so every wording ever stored has to be recognised, not just
       the current one. */
    if (message.author === "visitor" || message.role === "user") return false;
    return /has joined the conversation|representative (has )?joined|joined this chat|member of our team has joined/i.test(
      String(message.content || "")
    );
  }

  function transcriptMessages(messages, hideResolved) {
    var seen = {};
    return messages.filter(function (message) {
      if (isJoinNotice(message)) return false;
      /* The resolved banner already says this; a second identical line under
         the last messages is the repetition this fix removes. */
      if (
        hideResolved &&
        message.author === "system" &&
        /^this conversation has been resolved\.?$/i.test(String(message.content || "").trim())
      ) {
        return false;
      }
      if (message.author === "system") {
        var seenKey = "system:" + message.content;
        if (seen[seenKey]) return false;
        seen[seenKey] = true;
      }
      return true;
    });
  }

  /* The whole transcript is rebuilt from one source of truth every time, so a
     message cannot appear twice and the welcome line cannot be repeated. */
  function render(note) {
    log.innerHTML = "";
    /* Toggle the history-view class to adjust layout when viewing a previous
       conversation: the log area gets less padding and the history box stays
       compact at the top. */
    panel.classList.toggle("is-history-view", Boolean(state.viewing));
    var messages = state.viewing ? state.viewing.messages : state.messages;
    /* The resolved status is always represented by the banner or the note; the
       duplicate stored line never needs to be drawn as a message. */
    var items = transcriptMessages(messages || [], true);

    /* Exactly one status banner, first in the conversation. It follows the
       server status, so it survives a refresh and moves down never. A saved
       history view has no live status, so it uses the stored notice itself. */
    var showJoined =
      (!state.viewing && state.status === "human_active") ||
      (messages || []).some(isJoinNotice);
    if (showJoined) {
      addNote("A representative joined the chat. Replies now come from our team.", "sbdw-banner sbdw-banner--team");
    }
    if (!state.viewing && paused && !isEnded()) {
      addNote("This AI assistant is temporarily unavailable.", "sbdw-banner sbdw-banner--team");
    }
    if (!state.viewing && isEnded()) {
      addNote("This conversation has been resolved.", "sbdw-banner sbdw-banner--resolved");
    }

    if (!items.length && !isEnded()) {
      if (!paused) {
        addMessage({ role: "assistant", author: "ai", content: config.welcomeMessage });
      }
    } else {
      items.forEach(addMessage);
    }

    if (!state.viewing && state.status === "human_requested" && !state.takeover) {
      addNote(
        state.support && state.support.expiresAt
          ? "Your request is with the team. The live countdown is below."
          : "Your request is with the team. We will get back to you as soon as possible.",
        "sbdw-note"
      );
    }
    if (!state.viewing && isEnded()) {
      /* A clear, one-tap way to reach a person again: a new conversation, never
         a silent reopening of the resolved one. */
      var again = el("button", "sbdw-new", "Start a new conversation");
      again.type = "button";
      again.addEventListener("click", function () {
        startFresh(true);
      });
      log.appendChild(again);
    }
    if (!state.viewing && state.pending) {
      var box = el("div", "sbdw-retry");
      box.appendChild(el("span", "", "Not sent: “" + state.pending.text.slice(0, 80) + "”"));
      var retry = el("button", "", "Try again");
      retry.type = "button";
      retry.addEventListener("click", function () {
        var pending = state.pending;
        state.pending = null;
        sendMessage(pending.text, pending.clientId);
      });
      box.appendChild(retry);
      log.appendChild(box);
    }
    if (note) addNote(note);

    paintWait();
    paintControls();
    scroll();
  }

  function loadHistory() {
    if (!visitorId) return Promise.resolve();
    return fetch(base + "/api/widget/" + key + "/visitor/" + encodeURIComponent(visitorId) + "/conversations")
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (data) {
        if (!data) return;
        state.history = data.conversations || [];
        if (!state.conversationId && data.open && data.open.id) {
          state.conversationId = data.open.id;
          writeStore(conversationStore, state.conversationId);
          /* Rebuilding the open chat must not skip drawing the list: a returning
             visitor would otherwise get no "Previous chats" at all. */
          return loadConversation().then(function () {
            paintHistory();
            paintControls();
          });
        }
        paintHistory();
        paintControls();
      })
      .catch(function () {});
  }

  function paintHistory() {
    historyBox.innerHTML = "";
    if (!state.history.length) {
      historyBox.className = "sbdw-history";
      historyButton.setAttribute("aria-expanded", "false");
      return;
    }
    historyBox.appendChild(el("span", "sbdw-history-title", "Earlier conversations"));
    state.history.forEach(function (item) {
      var button = el("button", "sbdw-history-item");
      button.type = "button";
      button.appendChild(el("strong", "", item.title || "Website chat"));
      var when = item.updatedAt ? new Date(item.updatedAt).toLocaleString() : "";
      var ending = item.status === "resolved" ? "closed" : "open";
      button.appendChild(el("span", "", when + " · " + ending + " · tap to read"));
      button.addEventListener("click", function () {
        viewConversation(item);
      });
      historyBox.appendChild(button);
    });
  }

  function viewConversation(item) {
    setStatus("");
    /* When viewing a previous conversation, show the history box collapsed at
       the top so the user can see where they are and switch between conversations.
       The history box stays visible but collapsed. */
    historyBox.className = "sbdw-history";
    historyButton.setAttribute("aria-expanded", "false");
    /* Tapping the conversation that is already open is "return to the live
       chat", not "open a read-only copy of it". */
    if (item.id && item.id === state.conversationId) {
      exitView();
      return;
    }
    state.viewing = { id: item.id, title: item.title, messages: [] };
    render("Loading that conversation…");
    fetch(base + "/api/widget/" + key + "/conversation/" + encodeURIComponent(item.id))
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (data) {
        if (!data) {
          state.viewing = null;
          setStatus("That conversation is no longer available.");
          render();
          return;
        }
        state.viewing.messages = data.messages || [];
        render(
          data.status === "resolved"
            ? "This conversation has been resolved. Start a new chat whenever you are ready."
            : "You are reading an earlier conversation. Start a new chat to keep talking."
        );
      })
      .catch(function () {
        state.viewing = null;
        setStatus("Could not open that conversation.");
        render();
      });
  }

  /* Back to the live conversation. The stored conversation id is untouched, so
     this restores the exact same chat with its full transcript. */
  function exitView() {
    state.viewing = null;
    setStatus("");
    if (!state.conversationId) {
      state.messages = [];
      render();
      return Promise.resolve();
    }
    return loadConversation().then(function () {
      if (!isEnded()) {
        startStream();
        poll();
      }
    });
  }

  function loadConversation() {
    if (!state.conversationId) {
      render();
      return Promise.resolve();
    }
    return fetch(base + "/api/widget/" + key + "/conversation/" + encodeURIComponent(state.conversationId))
      .then(function (response) {
        if (response.status === 404) return { gone: true };
        return response.ok ? response.json() : null;
      })
      .then(function (data) {
        if (!data) return;
        if (data.gone) {
          state.conversationId = "";
          state.messages = [];
          state.status = "";
          state.takeover = false;
          writeStore(conversationStore, "");
          render();
          return;
        }
        state.status = data.status || "";
        state.takeover = state.status === "human_active";
        state.streamToken = data.streamToken || state.streamToken;
        state.messages = data.messages || [];
        /* The server's deadline is authoritative. A page refresh re-reads it
           instead of starting a new countdown. */
        if (data.support) applySupport(data.support, data.serverNow);
        if (state.status === "human_requested" && !state.takeover) {
          loadSupport();
        } else {
          stopWaitTicker();
        }
        /* Persist the adopted conversation under the shared key, so every tab
           and later visits reopen the same chat. */
        if (!readStore(conversationStore)) writeStore(conversationStore, state.conversationId);
        if (state.status === "resolved") {
          stopPoll();
          stopStream();
          /* A resolved chat is read-only history: a later refresh must not
             restore it as the open conversation. The transcript stays on
             screen until the visitor starts a new chat. */
          writeStore(conversationStore, "");
        } else {
          startStream();
        }
        render();
      })
      .catch(function () {});
  }

  function rememberEnded(id, title) {
    if (!id) return;
    state.history = state.history.filter(function (item) {
      return item.id !== id;
    });
    state.history.unshift({
      id: id,
      title: title || "Website chat",
      status: "resolved",
      updatedAt: new Date().toISOString(),
    });
    paintHistory();
  }

  function endRemotely(id) {
    if (!id) return Promise.resolve(null);
    return fetch(base + "/api/widget/" + key + "/conversation/" + id + "/end", { method: "POST" })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .catch(function () {
        return null;
      });
  }

  function conversationTitle() {
    var first = state.messages.filter(function (message) {
      return message.role === "user";
    })[0];
    return first ? first.content.slice(0, 60) : "Website chat";
  }

  function startFresh(previousEnded) {
    var previous = state.conversationId;
    state.conversationId = "";
    state.status = "";
    state.takeover = false;
    state.messages = [];
    state.viewing = null;
    state.pending = null;
    state.busy = false;
    writeStore(conversationStore, "");
    state.streamToken = "";
    state.offline = false;
    state.awaitingHuman = false;
    state.support = null;
    state.clockSkew = 0;
    stopWaitTicker();
    stopPoll();
    stopStream();
    setStatus("");
    if (previousEnded && previous) rememberEnded(previous, conversationTitle());
    render();
    input.focus();
  }

  function broadcast() {
    writeStore(pingStore, String(Date.now()));
  }

  function stopPoll() {
    if (polling) {
      clearInterval(polling);
      polling = null;
    }
  }

  /* Live updates. The signed stream token is issued by the server for this
     conversation and browser only. Polling remains the fallback. */
  function stopStream() {
    if (state.stream) {
      try {
        state.stream.close();
      } catch (error) {
        /* already closed */
      }
      state.stream = null;
    }
  }

  function startStream() {
    if (!state.conversationId || !state.streamToken || state.stream) return;
    if (typeof window.EventSource !== "function") return;
    var url =
      base +
      "/api/widget/" +
      key +
      "/conversation/" +
      encodeURIComponent(state.conversationId) +
      "/stream?token=" +
      encodeURIComponent(state.streamToken);
    var source;
    try {
      source = new window.EventSource(url);
    } catch (error) {
      return;
    }
    state.stream = source;
    source.addEventListener("message", function (event) {
      var payload;
      try {
        payload = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      if (!payload || !payload.message) return;
      if (payload.conversationId && payload.conversationId !== state.conversationId) return;
      var known = state.messages.some(function (message) {
        return message.id === payload.message.id;
      });
      if (!known) state.messages = state.messages.concat([payload.message]);
      if (state.status !== "resolved") render();
    });
    source.addEventListener("conversation", function (event) {
      var payload;
      try {
        payload = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      if (payload && payload.conversationId === state.conversationId) {
        state.status = payload.status || state.status;
        state.takeover = state.status === "human_active";
        if (state.takeover) {
          /* A team member accepted: the countdown stops immediately. */
          stopWaitTicker();
          state.awaitingHuman = true;
        }
        if (state.status === "human_requested" && !state.support) loadSupport();
        if (state.status === "resolved") {
          stopStream();
          stopPoll();
          writeStore(conversationStore, "");
        }
        render();
      }
    });
    source.onerror = function () {
      stopStream();
      poll();
    };
  }

  function poll() {
    if (state.stream || polling || !state.conversationId) return;
    polling = setInterval(function () {
      if (!open || !state.conversationId || isEnded() || state.viewing) return;
      loadConversation();
    }, 6000);
  }

  function showPanel() {
    open = true;
    panel.style.display = "flex";
    bubble.setAttribute("aria-label", "Close chat");
    /* Closing and reopening the widget restores the active conversation, not
       the last history page that happened to be open. */
    if (state.viewing) state.viewing = null;
    paintControls();
    if (state.conversationId) {
      loadConversation().then(function () {
        if (!isEnded()) poll();
      });
    } else {
      loadHistory();
      render();
    }
    if (!paused) input.focus();
  }

  function hidePanel() {
    open = false;
    panel.style.display = "none";
    bubble.setAttribute("aria-label", "Open chat");
  }

  bubble.addEventListener("click", function () {
    if (open) hidePanel();
    else showPanel();
  });
  close.addEventListener("click", hidePanel);

  backButton.addEventListener("click", function () {
    exitView();
  });

  detailsLink.addEventListener("click", function () {
    details.className = details.className.indexOf("is-open") >= 0 ? "sbdw-details" : "sbdw-details is-open";
  });

  newChatButton.addEventListener("click", function () {
    /* Never call an end/resolve endpoint because of a navigation action. From
       a history view "New chat" simply goes back to the live conversation. */
    if (state.viewing) {
      exitView();
      return;
    }
    var previous = state.conversationId;
    /* Only a conversation that already exists needs ending; an untouched chat
       simply resets. */
    if (previous) {
      endRemotely(previous);
      rememberEnded(previous, conversationTitle());
    }
    startFresh(false);
  });

  endChatButton.addEventListener("click", function () {
    setStatus("");
    if (!state.conversationId) return;
    var id = state.conversationId;
    endChatButton.disabled = true;
    endRemotely(id)
      .then(function (data) {
        if (!data || data.status !== "resolved") {
          throw new Error("We could not end the chat right now. Please try again.");
        }
        state.status = "resolved";
        rememberEnded(id, conversationTitle());
        stopPoll();
        stopStream();
        /* The closed chat stays readable in this session and in Previous chats,
           but a reload starts a genuinely new conversation instead of
           reopening a conversation that has ended. */
        writeStore(conversationStore, "");
        render();
      })
      .catch(function (error) {
        setStatus(error.message);
      })
      .then(function () {
        endChatButton.disabled = false;
        paintControls();
      });
  });

  function post(path, body) {
    return fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) {
          var error = new Error(data.error || "Something went wrong. Please try again.");
          error.code = data.code || "";
          error.data = data;
          throw error;
        }
        return data;
      });
    });
  }

  function showTyping() {
    if (log.querySelector("[data-typing]")) return;
    var typing = el("div", "sbdw-msg sbdw-msg--ai sbdw-typing");
    typing.setAttribute("data-typing", "1");
    typing.setAttribute("aria-label", "Assistant is typing");
    typing.innerHTML = "<span></span><span></span><span></span>";
    log.appendChild(typing);
    scroll();
  }

  function hideTyping() {
    var typing = log.querySelector("[data-typing]");
    if (typing && typing.parentNode) typing.parentNode.removeChild(typing);
  }

  /* Every send uses one client id for the lifetime of that message, including
     retries, so the server can recognise a repeat and answer it once. */
  function sendMessage(text, clientId) {
    if (!text || state.busy || isLocked() || paused) return;
    var messageId = clientId || newId();
    state.busy = true;
    state.pending = null;
    setStatus("");

    if (!clientId) {
      state.messages = state.messages.concat([{ role: "user", author: "visitor", content: text }]);
    }
    render();
    showTyping();
    paintControls();

    post("/api/widget/" + key + "/chat", {
      message: text,
      conversationId: state.conversationId || undefined,
      visitorId: visitorId,
      clientMessageId: messageId,
    })
      .then(function (data) {
        hideTyping();
        state.conversationId = data.conversationId || state.conversationId;
        writeStore(conversationStore, state.conversationId);
        state.status = "open";
        state.takeover = Boolean(data.takeover);
        state.pending = null;
        if (data.pending) {
          /* The first attempt is still producing the answer; the poll collects
             it. Nothing is sent twice. */
          setStatus("Still working on a reply — this can take a moment.");
        } else if (data.confirmationSent) {
          setStatus("");
        }
        return loadConversation().then(function () {
          if (state.takeover) poll();
          broadcast();
          loadHistory();
        });
      })
      .catch(function (error) {
        hideTyping();
        if (error.code === "CONVERSATION_ENDED") {
          state.status = "resolved";
          rememberEnded(state.conversationId, conversationTitle());
          stopPoll();
          setStatus(error.message);
          render();
          return;
        }
        if (error.data && error.data.conversationId) {
          state.conversationId = error.data.conversationId;
          writeStore(conversationStore, state.conversationId);
        }

        /* The server stores the message before it calls the assistant, so an
           assistant failure is not a delivery failure. Never tell the visitor
           "not sent" for a message that is already saved. */
        var saved = Boolean(error.data && (error.data.userMessageId || error.data.conversationId));
        if (saved) {
          state.pending = null;
          setStatus("");
          var savedNote =
            error.code === "SERVICE_CANCELED"
              ? "This AI assistant is temporarily unavailable."
              : error.code === "AI_UNAVAILABLE"
                ? "Our assistant could not answer this one. Your message is saved and the team has been notified — leave your details and we will reply."
                : "Your message is saved. " + error.message;
          if (error.code === "AI_UNAVAILABLE") details.className = "sbdw-details is-open";
          return loadConversation().then(function () {
            render(savedNote);
            /* The message was stored, so the chat belongs in Previous chats even
               though the assistant never answered. */
            loadHistory();
          });
        }

        /* Nothing reached the server: keep the text and its id so "try again"
           cannot create a duplicate if it did arrive after all. */
        state.pending = { text: text, clientId: messageId };
        setStatus(error.message);
        return loadConversation().then(function () {
          render();
        });
      })
      .then(function () {
        state.busy = false;
        paintControls();
      });
  }

  /* "Talk to a Human": the server changes the status, pauses the AI and
     notifies the business owner. The visitor keeps the whole transcript. */
  function ensureConversation() {
    if (state.conversationId) return Promise.resolve(state.conversationId);
    return post("/api/widget/" + key + "/conversation", { visitorId: visitorId }).then(
      function (data) {
        state.conversationId = data.conversationId;
        state.streamToken = data.streamToken || "";
        writeStore(conversationStore, state.conversationId);
        return state.conversationId;
      }
    );
  }

  humanButton.addEventListener("click", function () {
    if (state.busy || isLocked()) return;
    state.busy = true;
    setStatus("");
    paintControls();
    ensureConversation()
      .then(function (id) {
        return post("/api/widget/" + key + "/conversation/" + id + "/human", {
          visitorId: visitorId,
        });
      })
      .then(function (data) {
        state.conversationId = data.conversationId || state.conversationId;
        writeStore(conversationStore, state.conversationId);
        state.status = data.status || "human_requested";
        state.takeover = state.status === "human_active";
        state.awaitingHuman = true;
        /* The countdown panel replaces the old one-line offline notice. */
        state.offline = false;
        state.streamToken = data.streamToken || state.streamToken;
        setStatus(data.queueFull ? data.message || "" : "");
        state.support = null;
        applySupport(
          {
            status: data.status,
            availability: data.availability,
            waitMinutes: data.waitMinutes,
            requestedAt: data.requestedAt,
            expiresAt: data.expiresAt,
            remainingSeconds: data.remainingSeconds,
            expired: data.expired,
            contactRequired: data.contactRequired,
            canWait: data.status === "human_requested",
          },
          null
        );
        if (data.queueFull) {
          /* No place in the queue: the contact form is the useful next step. */
          state.support = state.support || {
            availability: data.availability || "available",
            waitMinutes: null,
            expiresAt: null,
            expired: false,
            contactRequired: true,
            canWait: false,
            contactSent: false,
          };
          state.support.expired = true;
          stopWaitTicker();
        }
        render();
        return loadConversation().then(function () {
          startStream();
          loadHistory();
          if (state.status === "human_requested") loadSupport();
        });
      })
      .catch(function (error) {
        setStatus(error.message);
      })
      .then(function () {
        state.busy = false;
        paintControls();
      });
  });

  /* Contact details after the expected wait elapsed. They are stored on the
     existing support request and the request stays open for the business. */
  wForm.addEventListener("submit", function (event) {
    event.preventDefault();
    if (state.busy) return;
    if (!state.conversationId) {
      setStatus("Please start a chat first.");
      return;
    }
    if (!wEmail.value.trim() && !wPhone.value.trim()) {
      setStatus("Add an email address or a phone number so the team can reply.");
      return;
    }
    state.busy = true;
    setStatus("");
    paintControls();
    post("/api/widget/" + key + "/conversation/" + state.conversationId + "/enquiry", {
      visitorId: visitorId,
      name: wName.value.trim(),
      email: wEmail.value.trim(),
      phone: wPhone.value.trim(),
      message: wMessage.value.trim() || "Requested a human and left contact details.",
    })
      .then(function () {
        state.support = state.support || {};
        state.support.contactSent = true;
        wMessage.value = "";
        return loadConversation().then(function () {
          render("Thank you — your details are with the team and we will be in touch.");
        });
      })
      .catch(function (error) {
        setStatus(error.message);
      })
      .then(function () {
        state.busy = false;
        paintControls();
      });
  });

  /* Keep waiting: the request stays open and the visitor may still be joined. */
  wWait.addEventListener("click", function () {
    setStatus("You are still in the queue. We will join this chat as soon as we can.");
    wForm.style.display = "none";
    wWait.style.display = "none";
    wText.textContent = "Your request is still open. Please keep this chat open.";
    wTitle.textContent = "Waiting for the team";
  });

  offlineBox.addEventListener("submit", function (event) {
    event.preventDefault();
    if (state.busy) return;
    if (!state.conversationId) {
      setStatus("Please start a chat first.");
      return;
    }
    state.busy = true;
    setStatus("");
    paintControls();
    post("/api/widget/" + key + "/conversation/" + state.conversationId + "/enquiry", {
      visitorId: visitorId,
      name: oName.value.trim(),
      email: oEmail.value.trim(),
      phone: oPhone.value.trim(),
      message: oMessage.value.trim(),
    })
      .then(function () {
        state.offline = false;
        state.awaitingHuman = true;
        oMessage.value = "";
        return loadConversation().then(function () {
          render("Thank you — your details are with the team and we will get back to you.");
        });
      })
      .catch(function (error) {
        setStatus(error.message);
      })
      .then(function () {
        state.busy = false;
        paintControls();
      });
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (paused) return;
    var message = input.value.trim();
    if (!message) return;
    input.value = "";
    sendMessage(message, "");
  });

  details.addEventListener("submit", function (event) {
    event.preventDefault();
    if (state.busy || isLocked()) return;
    state.busy = true;
    setStatus("");
    paintControls();
    post("/api/widget/" + key + "/lead", {
      conversationId: state.conversationId || undefined,
      visitorId: visitorId,
      name: dName.value.trim(),
      email: dEmail.value.trim(),
      phone: dPhone.value.trim(),
      service: dService.value.trim(),
    })
      .then(function (data) {
        state.conversationId = data.conversationId || state.conversationId;
        writeStore(conversationStore, state.conversationId);
        details.className = "sbdw-details";
        render(
          data.confirmationSent
            ? "Thank you — the team has your details and we emailed you a confirmation."
            : "Thank you — the team has your details."
        );
        loadHistory();
      })
      .catch(function (error) {
        setStatus(error.message);
      })
      .then(function () {
        state.busy = false;
        paintControls();
      });
  });

  /* A second tab shares the same visitor and conversation. When one tab sends a
     message or starts a conversation, the others reload instead of diverging. */
  window.addEventListener("storage", function (event) {
    if (!event.key) return;
    if (event.key === pingStore || event.key === conversationStore) {
      var stored = readStore(conversationStore);
      if (stored !== state.conversationId) {
        state.conversationId = stored;
        state.viewing = null;
        state.messages = [];
      }
      if (event.key === pingStore) loadHistory();
      if (state.conversationId) loadConversation();
      else render();
    }
  });

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible" && open && state.conversationId && !isEnded()) {
      loadConversation();
    }
  });

  function paint() {
    var bg = config.color || "#0b5cff";
    var fg = textColor(bg);
    head.style.background = bg;
    head.style.color = fg;
    bubble.style.background = bg;
    bubble.style.color = fg;
    send.style.background = bg;
    send.style.color = fg;
    dSend.style.background = bg;
    dSend.style.color = fg;
    detailsLink.style.color = bg;
    newChatButton.style.color = bg;
    endChatButton.style.color = bg;
    historyButton.style.color = bg;
    title.textContent = config.name;
    subtitle.textContent = config.businessName ? config.businessName : "Ask us anything";
    root.className = "sbdw-root sbdw-root--" + (config.position === "left" ? "left" : "right");
  }

  function mount() {
    if (attached) return;
    attached = true;
    paint();
    document.head.appendChild(style);
    document.body.appendChild(root);
    paintHistory();
    paintControls();
    if (state.conversationId) {
      loadConversation().then(loadHistory);
    } else {
      loadHistory();
    }
  }

  function loadConfig(attempt) {
    fetch(base + "/api/widget/" + key)
      .then(function (response) {
        if (response.ok) return response.json();
        if (response.status >= 500) throw new Error("server warming up");
        return null;
      })
      .then(function (data) {
        if (!data || !data.assistant || !data.assistant.active) return;
        config = data.assistant;
        paused = data && data.paused === true;
        mount();
      })
      .catch(function () {
        if (attempt < 5) {
          setTimeout(function () {
            loadConfig(attempt + 1);
          }, 1500 * attempt);
        }
      });
  }

  loadConfig(1);
})();
