/* Browser side of phone notifications.
 *
 * The Firebase SDK is loaded from the official CDN on demand — only when it is
 * needed — so the dashboard bundle stays small and no server credential is ever
 * involved.
 *
 * Registration rules that keep notifications reliable:
 *  - One worker URL for the "/" scope, always carrying the public config. A
 *    page load can therefore never replace the push-enabled worker with one
 *    that has no configuration (the old intermittent-failure cause).
 *  - The current token is re-read whenever the dashboard becomes visible and
 *    whenever permission is already granted, so a rotated FCM token is
 *    re-registered instead of silently dropping deliveries.
 *  - With the tab focused Firebase does not show anything by itself; this
 *    module displays the notification through the worker.
 */

const SDK = "11.6.1";
const APP_SRC = `https://www.gstatic.com/firebasejs/${SDK}/firebase-app-compat.js`;
const MSG_SRC = `https://www.gstatic.com/firebasejs/${SDK}/firebase-messaging-compat.js`;
const WORKER_URL = "/firebase-messaging-sw.js";

let loading = null;
let foregroundStarted = false;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if ([...document.scripts].some((script) => script.src === src)) return resolve();
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("The notification library could not be loaded. Check your connection."));
    document.head.appendChild(script);
  });
}

async function loadFirebase() {
  if (window.firebase?.messaging) return window.firebase;
  if (!loading) {
    loading = (async () => {
      await loadScript(APP_SRC);
      await loadScript(MSG_SRC);
      return window.firebase;
    })().catch((error) => {
      loading = null;
      throw error;
    });
  }
  return loading;
}

export function pushSupport() {
  const secure = window.isSecureContext || location.hostname === "localhost";
  const supported =
    "serviceWorker" in navigator && "Notification" in window && "PushManager" in window;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone =
    window.matchMedia?.("(display-mode: standalone)")?.matches || navigator.standalone === true;
  return {
    supported: supported && secure,
    secure,
    ios,
    standalone,
    /* iOS only exposes web push to Home Screen apps. */
    needsHomeScreen: ios && !standalone,
    permission: typeof Notification !== "undefined" ? Notification.permission : "default",
  };
}

async function publicConfig(fallback) {
  if (fallback?.config?.projectId) return fallback;
  try {
    const response = await fetch("/api/push/public", { credentials: "include", cache: "no-store" });
    if (!response.ok) return fallback;
    return await response.json();
  } catch {
    return fallback;
  }
}

/**
 * Register (or refresh) the single root-scope worker, always with the public
 * Firebase config when the server has one. Safe to call on every page load.
 */
export async function registerMessagingWorker(config) {
  if (!("serviceWorker" in navigator)) return null;
  const resolved = await publicConfig(config);
  const params = resolved?.config?.projectId
    ? `?${new URLSearchParams({ config: JSON.stringify(resolved.config) }).toString()}`
    : "";
  const registration = await navigator.serviceWorker.register(`${WORKER_URL}${params}`, { scope: "/" });
  if (resolved?.config?.projectId) {
    const ready = await navigator.serviceWorker.ready.catch(() => null);
    (ready || registration)?.active?.postMessage({ type: "SBD_PUSH_CONFIG", config: resolved.config });
  }
  return registration;
}

/**
 * Ask for permission, register the worker, get an FCM token and return it.
 * Throws a readable error for every failure the owner can act on.
 */
export async function enablePhoneNotifications(publicConfigInput) {
  const support = pushSupport();
  if (!support.secure) {
    throw new Error("Phone notifications need this site to be served over HTTPS.");
  }
  if (!support.supported) {
    throw new Error("This browser does not support web push notifications.");
  }
  if (support.needsHomeScreen) {
    throw new Error(
      "On iPhone or iPad, add this site to your Home Screen first (Share → Add to Home Screen), then open it from there and try again."
    );
  }
  const resolved = await publicConfig(publicConfigInput);
  if (!resolved?.config?.projectId || !resolved?.vapidKey) {
    throw new Error("Phone notifications are not configured on this server yet.");
  }

  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error("Notification permission was not granted. You can allow it in your browser settings.");
  }

  const registration = await registerMessagingWorker(resolved);
  await navigator.serviceWorker.ready;

  const firebase = await loadFirebase();
  const app = firebase.apps?.length ? firebase.app() : firebase.initializeApp(resolved.config);
  const messaging = firebase.messaging(app);
  const token = await messaging.getToken({
    vapidKey: resolved.vapidKey,
    serviceWorkerRegistration: registration,
  });
  if (!token) throw new Error("The browser did not return a notification token. Try again.");
  return token;
}

/* The browser's existing token, if this device is already registered. */
export async function existingToken(publicConfigInput) {
  try {
    if (typeof Notification !== "undefined" && Notification.permission !== "granted") return "";
    const resolved = await publicConfig(publicConfigInput);
    if (!resolved?.config?.projectId) return "";
    const registration = await navigator.serviceWorker.getRegistration("/");
    if (!registration) return "";
    const firebase = await loadFirebase();
    const app = firebase.apps?.length ? firebase.app() : firebase.initializeApp(resolved.config);
    return (await firebase.messaging(app).getToken({
      vapidKey: resolved.vapidKey,
      serviceWorkerRegistration: registration,
    })) || "";
  } catch {
    return "";
  }
}

/**
 * Keep this device's token current. Called on dashboard load and when the tab
 * becomes visible: a refreshed token is re-registered with the server, which is
 * what stops "it worked yesterday" notification failures.
 */
export async function syncDeviceToken(publicConfigInput, device = {}) {
  const support = pushSupport();
  if (!support.supported || support.permission !== "granted") return { synced: false, reason: "permission" };
  const token = await existingToken(publicConfigInput);
  if (!token) return { synced: false, reason: "no-token" };
  try {
    const response = await fetch("/api/notifications/push/devices", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token,
        label: device.label || defaultLabel(),
        platform: device.platform || (/Android/i.test(navigator.userAgent) ? "android" : "web"),
        userAgent: String(navigator.userAgent || "").slice(0, 300),
      }),
    });
    if (!response.ok) return { synced: false, reason: `http-${response.status}`, token };
    return { synced: true, token };
  } catch (error) {
    return { synced: false, reason: error.message, token };
  }
}

function defaultLabel() {
  if (/Android/i.test(navigator.userAgent)) return "Android phone";
  if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) return "iPhone or iPad";
  return "This browser";
}

/**
 * Foreground delivery. Firebase only calls this for a message when a tab is
 * visible, and it never displays anything itself in that case. The worker shows
 * the alert with the same tag the server used, so it replaces rather than
 * duplicates the background one.
 */
export async function startForegroundNotifications(publicConfigInput, onPayload) {
  if (foregroundStarted) return;
  try {
    const resolved = await publicConfig(publicConfigInput);
    if (!resolved?.config?.projectId) return;
    const firebase = await loadFirebase();
    const app = firebase.apps?.length ? firebase.app() : firebase.initializeApp(resolved.config);
    const messaging = firebase.messaging(app);
    messaging.onMessage((payload) => {
      const data = payload?.data || {};
      const title = data.title || payload?.notification?.title || "SBD Solutions";
      const body = data.body || payload?.notification?.body || "You have a new update.";
      const link = data.link || "/dashboard";
      try {
        navigator.serviceWorker.ready
          .then((registration) =>
            registration.showNotification(title, {
              body,
              icon: "/pwa-192.png",
              badge: "/favicon-64.png",
              tag: data.tag || "sbd",
              renotify: false,
              requireInteraction: data.requireInteraction === "1",
              data: { link, kind: data.kind || "" },
            })
          )
          .catch(() => {});
      } catch {
        /* permission revoked between events */
      }
      window.dispatchEvent(new CustomEvent("sbd:push", { detail: { data, title, body, link } }));
      if (typeof onPayload === "function") onPayload(payload);
    });
    foregroundStarted = true;
  } catch {
    /* foreground display is an enhancement; in-app notifications still arrive */
  }
}

/* A notification click in the worker can hand a deep link back to the app. */
export function listenForPushNavigation(navigate) {
  if (!("serviceWorker" in navigator)) return () => {};
  const handler = (event) => {
    const link = event.data?.type === "SBD_PUSH_CLICK" ? event.data.link : "";
    if (!link) return;
    if (typeof navigate === "function") navigate(link);
    else if (link.startsWith("/")) window.location.assign(link);
  };
  navigator.serviceWorker.addEventListener("message", handler);
  return () => navigator.serviceWorker.removeEventListener("message", handler);
}

export async function deleteToken(publicConfigInput) {
  try {
    const firebase = await loadFirebase();
    if (!firebase.apps?.length) return;
    await firebase.messaging(firebase.app()).deleteToken();
  } catch {
    /* best effort: the server row is removed by the caller anyway */
  }
}
