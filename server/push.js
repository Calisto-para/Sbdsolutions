import crypto from "node:crypto";
import { env } from "./env.js";

/* Firebase Cloud Messaging (HTTP v1).
 *
 * Sending a push needs a short-lived OAuth token minted from the service
 * account, and the service-account private key must never reach the browser.
 * Everything here is server-only; the frontend receives just the public web
 * config (API key, project id, app id, sender id and the VAPID key).
 *
 * No firebase-admin dependency: the token is a standard signed JWT, which
 * node:crypto can produce. That keeps the deploy small and avoids a second
 * credential system.
 */

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

const privateKey = () =>
  String(env.firebase.privateKey || "").replace(/\\n/g, "\n").trim();

/* The server side (service account) can mint tokens and send messages. */
export const serviceAccountConfigured = () =>
  Boolean(env.firebase.projectId && env.firebase.clientEmail && privateKey());

/* The browser side needs the public web app values as well as the VAPID key.
   Reporting "configured" when these are missing used to make the dashboard
   enable button fail inside getToken with a generic error. */
export const webConfigConfigured = () =>
  Boolean(
    env.firebase.apiKey && env.firebase.appId && env.firebase.senderId
  );

export const pushConfigured = () =>
  Boolean(
    serviceAccountConfigured() &&
      webConfigConfigured() &&
      env.firebase.vapidKey
  );

/* Field names only — never values. Used by the diagnostics panel so an
   administrator can see exactly what is missing. */
export function missingPushFields() {
  const missing = [];
  if (!env.firebase.projectId) missing.push("FIREBASE_PROJECT_ID");
  if (!env.firebase.clientEmail) missing.push("FIREBASE_CLIENT_EMAIL");
  if (!privateKey()) missing.push("FIREBASE_PRIVATE_KEY");
  if (!env.firebase.apiKey) missing.push("FIREBASE_API_KEY");
  if (!env.firebase.appId) missing.push("FIREBASE_APP_ID");
  if (!env.firebase.senderId) missing.push("FIREBASE_MESSAGING_SENDER_ID");
  if (!env.firebase.vapidKey) missing.push("FIREBASE_VAPID_KEY");
  return missing;
}

/* The browser only ever receives these public values. */
export function pushPublicConfig() {
  return {
    enabled: pushConfigured(),
    config: pushConfigured()
      ? {
          apiKey: env.firebase.apiKey,
          authDomain: `${env.firebase.projectId}.firebaseapp.com`,
          projectId: env.firebase.projectId,
          messagingSenderId: env.firebase.senderId,
          appId: env.firebase.appId,
        }
      : null,
    vapidKey: env.firebase.vapidKey || "",
    missing: missingPushFields(),
    /* iOS needs the site added to the Home Screen before web push exists. */
    notes: {
      https: "Phone notifications need the site to be served over HTTPS.",
      ios: "On iPhone or iPad, open the site in Safari, tap Share, then Add to Home Screen. Open it from the Home Screen before enabling notifications.",
    },
  };
}

let cached = { token: "", expiresAt: 0 };

const base64url = (input) =>
  Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function accessToken() {
  if (!serviceAccountConfigured()) {
    throw new Error("The Firebase service account is not configured.");
  }
  const now = Math.floor(Date.now() / 1000);
  if (cached.token && cached.expiresAt > now + 60) return cached.token;

  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: env.firebase.clientEmail,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
    })
  );
  const signature = crypto
    .createSign("RSA-SHA256")
    .update(`${header}.${claims}`)
    .sign(privateKey())
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${signature}`,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error(data.error_description || `Google rejected the service account (HTTP ${response.status}).`);
  }
  cached = {
    token: data.access_token,
    expiresAt: now + Number(data.expires_in || 3600),
  };
  return cached.token;
}

/* A token the install no longer owns. It is removed from the account so the
   owner is not notified into a void. A generic INVALID_ARGUMENT is NOT treated
   as an expired token: it is usually a malformed payload, and deleting the
   device would silently stop every future notification. */
const isGone = (status, body) => {
  if (status === 404) return true;
  const code = String(body?.error?.status || "");
  const message = String(body?.error?.message || "");
  if (/UNREGISTERED|NOT_FOUND/.test(code)) return true;
  return /registration token is not a valid|not a valid FCM registration|token.*(expired|unregistered)/i.test(
    message
  );
};

const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Verify the service account can mint an OAuth token. Used by the diagnostics
   view so "configured: true" is never mistaken for "working". */
export async function verifyCredentials() {
  if (!serviceAccountConfigured()) {
    return {
      ok: false,
      error: "The Firebase service account is incomplete (project id, client email or private key missing).",
    };
  }
  try {
    cached = { token: "", expiresAt: 0 };
    await accessToken();
    return { ok: true, error: "" };
  } catch (error) {
    return { ok: false, error: String(error.message || "credential check failed").slice(0, 300) };
  }
}

/**
 * Send one notification to many devices.
 *
 * The message is DATA-ONLY. Firebase's browser SDK displays a `notification`
 * payload automatically, and a background handler that also calls
 * showNotification() then draws the same alert twice (or draws it once and the
 * handler never runs because the SDK already consumed the event). Sending data
 * only, and displaying it in our service worker, gives exactly one notification
 * per event with a tag that replaces an older one instead of stacking.
 *
 * Returns { sent, failed, invalid, failedTokens, messageIds, detail } and never
 * throws for a single device: one bad token must not lose the notification for
 * the owner's other phones. Temporary FCM/timeout failures are retried.
 */
export async function sendPush(tokens, payload) {
  const list = [...new Set((tokens || []).filter(Boolean))];
  if (!list.length) {
    return { sent: 0, failed: 0, invalid: [], failedTokens: [], messageIds: [], detail: "no devices" };
  }
  if (!pushConfigured()) {
    return { sent: 0, failed: 0, invalid: [], failedTokens: [], messageIds: [], detail: "not configured" };
  }

  let token;
  try {
    token = await accessToken();
  } catch (error) {
    console.error(`[push] ${error.message}`);
    return {
      sent: 0,
      failed: list.length,
      invalid: [],
      failedTokens: list,
      messageIds: [],
      detail: error.message,
    };
  }

  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(
    env.firebase.projectId
  )}/messages:send`;

  const absoluteLink = /^https?:\/\//i.test(payload.link || "")
    ? payload.link
    : `${String(env.appUrl || "").replace(/\/$/, "")}${payload.link || "/dashboard"}`;

  const data = Object.fromEntries(
    Object.entries({
      title: payload.title || "SBD Solutions",
      body: payload.body || "",
      link: payload.link || "/dashboard",
      tag: payload.tag || "sbd",
      kind: payload.kind || "",
      conversationId: payload.conversationId || "",
      requireInteraction: payload.requireInteraction ? "1" : "",
      ...(payload.data || {}),
    }).map(([key, value]) => [key, String(value ?? "")])
  );

  const body = {
    message: {
      token: "",
      data,
      android: { priority: payload.priority === "high" ? "high" : "normal" },
      webpush: {
        headers: {
          Urgency: payload.priority === "high" ? "high" : "normal",
          TTL: "600",
        },
        fcm_options: { link: absoluteLink },
      },
    },
  };

  let sent = 0;
  let failed = 0;
  const invalid = [];
  const failedTokens = [];
  const messageIds = [];
  const failures = [];

  /* Small batches: FCM allows plenty of concurrency, but a burst of hundreds
     of devices should not open hundreds of sockets at once. */
  for (let i = 0; i < list.length; i += 10) {
    const batch = list.slice(i, i + 10);
    await Promise.all(
      batch.map(async (deviceToken) => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const response = await fetch(endpoint, {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ message: { ...body.message, token: deviceToken } }),
              signal: AbortSignal.timeout(15000),
            });
            const result = await response.json().catch(() => ({}));
            if (response.ok) {
              sent += 1;
              if (result?.name) messageIds.push(result.name);
              return;
            }
            if (isGone(response.status, result)) {
              failed += 1;
              invalid.push(deviceToken);
              failures.push(`${response.status} token-unregistered`);
              return;
            }
            /* The OAuth token can expire or be revoked between sends. Clear it
               and retry once with a fresh one. */
            if (response.status === 401 && attempt === 0) {
              cached = { token: "", expiresAt: 0 };
              token = await accessToken();
              continue;
            }
            const retryable = RETRYABLE.has(response.status);
            if (retryable && attempt < 2) {
              await sleep(300 * (attempt + 1) * (attempt + 1));
              continue;
            }
            failed += 1;
            failedTokens.push(deviceToken);
            failures.push(`${response.status} ${result?.error?.status || ""}`.trim());
            return;
          } catch (error) {
            if (attempt < 2) {
              await sleep(300 * (attempt + 1) * (attempt + 1));
              continue;
            }
            failed += 1;
            failedTokens.push(deviceToken);
            failures.push(String(error.message || "network error").slice(0, 120));
            return;
          }
        }
      })
    );
  }

  return {
    sent,
    failed,
    invalid,
    failedTokens,
    messageIds,
    detail: failures.slice(0, 3).join(" | "),
  };
}
