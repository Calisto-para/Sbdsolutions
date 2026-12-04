/* SBD Solutions service worker.
 *
 * One worker serves both the installable app and Firebase Cloud Messaging:
 * two workers cannot share the "/" scope, so caching and push live together.
 *
 * Privacy rules:
 *  - Only public, static files are cached (icons, manifest, hashed assets,
 *    fonts). /api responses, authenticated HTML, payment pages and anything
 *    sent with no-store are never stored.
 *  - Navigations are network-first, so a signed-out browser never gets a
 *    cached signed-in dashboard. The only HTML kept is the offline page.
 *
 * Push configuration:
 *  - The worker is registered at "/" and must know the public Firebase web
 *    config after every browser restart, not only in the tab that enabled
 *    notifications. It therefore reads the config from the query string when
 *    present, and otherwise asks the server for the public values
 *    (/api/push/public). That removes the old failure mode where a page load
 *    re-registered the worker without config and background notifications
 *    silently stopped until the owner enabled them again.
 *  - Notifications are data-only: the server sends title/body/link in `data`
 *    and this worker is the single place that displays them, so an event can
 *    never produce two alerts.
 */
/* eslint-disable no-undef */
importScripts("https://www.gstatic.com/firebasejs/11.6.1/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/11.6.1/firebase-messaging-compat.js");

const CACHE_VERSION = "sbd-static-v1";
const OFFLINE_URL = "/offline.html";
const PRECACHE = [
  OFFLINE_URL,
  "/manifest.webmanifest",
  "/pwa-192.png",
  "/pwa-512.png",
  "/favicon-32.png",
  "/brand/sbd-solutions-mark.png",
];

let messagingReady = null;

/* Messages displayed in the last few seconds, keyed by tag and text. The raw
   push listener below and the Firebase background handler can both see the
   same message; this keeps exactly one notification per event. */
const shown = new Map();
function claimNotification(tag, body) {
  const key = `${tag}|${body}`;
  const now = Date.now();
  const last = shown.get(key) || 0;
  if (now - last < 5000) return false;
  shown.set(key, now);
  if (shown.size > 40) {
    for (const [entry, at] of shown) if (now - at > 60000) shown.delete(entry);
  }
  return true;
}

function display(payload) {
  const data = payload.data || {};
  const notification = payload.notification || {};
  /* A notification payload is displayed by the Firebase SDK itself. Only
     data-only messages (what this server sends) need our own display. */
  if (notification.title || notification.body) return Promise.resolve();
  const title = data.title || "SBD Solutions";
  const body = data.body || "You have a new update.";
  const tag = data.tag || "sbd";
  if (!claimNotification(tag, body)) return Promise.resolve();
  return self.registration.showNotification(title, {
    body,
    icon: "/pwa-192.png",
    badge: "/favicon-64.png",
    tag,
    renotify: false,
    requireInteraction: data.requireInteraction === "1",
    data: {
      link: data.link || "/dashboard",
      kind: data.kind || "",
      conversationId: data.conversationId || "",
    },
  });
}

/* Registered synchronously, before any awaited Firebase setup, so a message
   that arrives during worker start-up is still displayed. */
self.addEventListener("push", (event) => {
  let payload = null;
  try {
    payload = event.data ? event.data.json() : null;
  } catch {
    payload = null;
  }
  if (!payload) return;
  event.waitUntil(display(payload).catch(() => {}));
});

function publicConfigFromQuery() {
  try {
    const params = new URLSearchParams(self.location.search);
    const raw = params.get("config");
    if (!raw) return null;
    const config = JSON.parse(decodeURIComponent(raw));
    return config && config.projectId ? config : null;
  } catch {
    return null;
  }
}

async function fetchPublicConfig() {
  try {
    const response = await fetch("/api/push/public", { cache: "no-store" });
    if (!response.ok) return null;
    const data = await response.json();
    return data && data.enabled && data.config && data.config.projectId ? data.config : null;
  } catch {
    return null;
  }
}

async function initMessaging() {
  if (messagingReady) return messagingReady;
  messagingReady = (async () => {
    const config = publicConfigFromQuery() || (await fetchPublicConfig());
    if (!config) return null;
    if (!firebase.apps || !firebase.apps.length) firebase.initializeApp(config);
    const messaging = firebase.messaging();
    messaging.onBackgroundMessage((payload) => display(payload));
    return messaging;
  })();
  return messagingReady;
}

initMessaging().catch((error) => console.error("[sw] push setup failed", error));

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_VERSION);
      /* A missing optional asset must not fail the whole install. */
      await Promise.all(
        PRECACHE.map((url) => cache.add(new Request(url, { cache: "reload" })).catch(() => {}))
      );
      /* New deployments take over without waiting for every tab to close. */
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE_VERSION).map((key) => caches.delete(key)));
      await self.clients.claim();
      /* Re-read the public config after an update; harmless when disabled. */
      return initMessaging().catch(() => null);
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
  /* A signed-in tab can hand the public config over without another request. */
  if (event.data && event.data.type === "SBD_PUSH_CONFIG" && event.data.config?.projectId) {
    try {
      if (!firebase.apps.length) firebase.initializeApp(event.data.config);
      messagingReady = null;
      initMessaging().catch(() => {});
    } catch (error) {
      console.error("[sw] push config message failed", error);
    }
  }
});

const isCacheableAsset = (url) => {
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith("/api/")) return false;
  return (
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/brand/") ||
    /\.(?:css|js|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|webmanifest)$/i.test(url.pathname)
  );
};

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  /* Never touch authenticated data or payment endpoints. */
  if (url.pathname.startsWith("/api/")) return;

  /* Navigations: always try the network first so a new build or a signed-out
     session is never served from a stale copy. */
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          return await fetch(request);
        } catch (error) {
          const cache = await caches.open(CACHE_VERSION);
          return (await cache.match(OFFLINE_URL)) || Response.error();
        }
      })()
    );
    return;
  }

  if (!isCacheableAsset(url)) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_VERSION);
      const cached = await cache.match(request);
      const network = fetch(request)
        .then((response) => {
          /* Only store complete, successful, public responses. */
          if (response.ok && response.type === "basic") cache.put(request, response.clone());
          return response;
        })
        .catch(() => null);
      return cached || (await network) || Response.error();
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const link = data.link || "/dashboard";
  const target = new URL(link, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const list = await clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of list) {
        if (client.url.startsWith(self.location.origin) && "focus" in client) {
          /* Send the deep link to the open dashboard before focusing, so the
             app can switch tabs without a full reload. */
          client.postMessage({ type: "SBD_PUSH_CLICK", link });
          await client.focus();
          return;
        }
      }
      await clients.openWindow(target);
    })()
  );
});
