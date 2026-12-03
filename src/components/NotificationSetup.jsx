import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import {
  enableAndRegisterDevice,
  pushSupport,
  startForegroundNotifications,
  syncDeviceToken,
} from "../lib/push";

/* Guided, permission-safe notification setup.
 *
 * This is the automatic part of device registration:
 *  - a signed-in customer or support staff member sees one clear explanation
 *    the first time they open the dashboard, with an explicit button;
 *  - permission is only ever requested from that button (never on page load),
 *    which is what Android, iOS and every browser require;
 *  - once permission is granted the device token is registered automatically,
 *    refreshed when the browser rotates it and re-synced when the tab becomes
 *    visible again;
 *  - installing the app re-runs the same setup, but still respects the
 *    permission the user granted (installation alone never grants it).
 */

const DISMISS_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const dismissKey = (userId) => `sbd:push:setup-dismissed:${userId || "account"}`;

function dismissed(userId) {
  try {
    const at = Number(localStorage.getItem(dismissKey(userId)) || 0);
    return Boolean(at) && Date.now() - at < DISMISS_DAYS * DAY_MS;
  } catch {
    return false;
  }
}

function rememberDismissal(userId) {
  try {
    localStorage.setItem(dismissKey(userId), String(Date.now()));
  } catch {
    /* private mode: the prompt simply shows again next time */
  }
}

export default function NotificationSetup({ userId }) {
  const [config, setConfig] = useState(null);
  const [support, setSupport] = useState(null);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [installedNow, setInstalledNow] = useState(false);
  const configRef = useRef(null);
  const lastSync = useRef(0);

  async function syncNow(cfg = configRef.current) {
    if (!cfg?.enabled) return;
    const result = await syncDeviceToken(cfg);
    if (result.synced) {
      startForegroundNotifications(cfg);
      window.dispatchEvent(new CustomEvent("sbd:notifications"));
    }
    return result;
  }

  useEffect(() => {
    if (!userId) return undefined;
    let cancelled = false;
    setSupport(pushSupport());

    const load = async () => {
      try {
        const cfg = await api("/notifications/push/config");
        if (cancelled) return;
        configRef.current = cfg;
        setConfig(cfg);
        const state = pushSupport();
        setSupport(state);
        if (!cfg?.enabled || !state.supported) return;
        if (state.permission === "granted") {
          /* Already allowed on this device: register/refresh silently. */
          lastSync.current = Date.now();
          await syncNow(cfg);
        } else if (!dismissed(userId)) {
          /* "default" gets the enable button; "denied" gets the settings
             explanation. Neither re-prompts after the user says not now. */
          setVisible(true);
        }
      } catch {
        /* Setup is an enhancement: in-app and email notifications continue. */
      }
    };
    load();

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (pushSupport().permission !== "granted") return;
      const now = Date.now();
      if (now - lastSync.current < 60 * 1000) return;
      lastSync.current = now;
      syncNow().catch(() => {});
    };
    const onInstalled = () => {
      setInstalledNow(true);
      const state = pushSupport();
      setSupport(state);
      setNotice(
        state.permission === "granted"
          ? "SBD Solutions is installed and notifications are on for this device."
          : "SBD Solutions is installed. Allow notifications to receive alerts on this device."
      );
      if (pushSupport().permission === "granted") syncNow().catch(() => {});
      else setVisible(true);
    };

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("appinstalled", onInstalled);
    };
    // The setup runs once per signed-in account; token refreshes are handled
    // by the visibility listener above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  async function enable() {
    setBusy("enable");
    setError("");
    setNotice("");
    try {
      const cfg = configRef.current || config;
      const result = await enableAndRegisterDevice(cfg);
      /* Enabling this device is an explicit opt-in to phone notifications. */
      await api("/notifications/preferences", { method: "PATCH", body: { push: true } }).catch(() => {});
      setSupport(pushSupport());
      startForegroundNotifications(cfg);
      setVisible(false);
      setNotice(
        installedNow
          ? "Notifications are on for this installed app. You can send a test from Notifications."
          : "Notifications are on for this device. You can send a test from Notifications."
      );
      window.dispatchEvent(new CustomEvent("sbd:notifications"));
      return result;
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  function hide() {
    rememberDismissal(userId);
    setNotice("");
    setVisible(false);
  }

  if (!visible && !notice) return null;
  if (!visible && error) return null;

  const permission = support?.permission || "default";
  const needsHomeScreen = Boolean(support?.needsHomeScreen);

  return (
    <section className="panel" aria-live="polite" aria-labelledby="push-setup-title">
      <div className="panel-head panel-head--row">
        <div>
          <h2 id="push-setup-title">
            {installedNow ? "Notifications for the installed app" : "Get alerts on this device"}
          </h2>
          <p>
            SBD Solutions can alert you here when a customer asks for a person, sends a new message,
            or a payment update needs your attention. Allow notifications once on this device — you
            stay in control and can change it any time.
          </p>
        </div>
        <span className={`admin-pill${permission === "granted" ? "" : " admin-pill--muted"}`}>
          {permission === "granted" ? "Allowed" : permission === "denied" ? "Blocked" : "Off"}
        </span>
      </div>

      {error ? <div className="form-alert form-alert--error">{error}</div> : null}
      {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}

      {needsHomeScreen ? (
        <div className="form-alert">
          <strong>On iPhone or iPad:</strong> add SBD Solutions to your Home Screen first — tap Share,
          then <em>Add to Home Screen</em>. Open it from the Home Screen, come back here and allow
          notifications. iOS only offers web push to installed Home Screen apps.
        </div>
      ) : permission === "denied" ? (
        <div className="form-alert">
          Notifications are blocked for this site in your browser. Open the browser&apos;s site
          settings, allow notifications for SBD Solutions, then reload this page. Email notifications
          keep working in the meantime.
        </div>
      ) : permission === "granted" ? (
        <p className="panel-note">
          This device is registered automatically. Open <strong>Notifications</strong> to send a test
          or manage your devices.
        </p>
      ) : null}

      <div className="dash-actions">
        {permission === "default" && !needsHomeScreen ? (
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={enable}
            disabled={busy === "enable"}
          >
            {busy === "enable" ? "Enabling…" : "Allow notifications"}
          </button>
        ) : null}
        {permission === "granted" ? (
          <button type="button" className="btn btn--ghost btn--sm" onClick={hide}>
            Done
          </button>
        ) : (
          <button type="button" className="btn btn--ghost btn--sm" onClick={hide} disabled={busy === "enable"}>
            Not now
          </button>
        )}
      </div>
    </section>
  );
}
