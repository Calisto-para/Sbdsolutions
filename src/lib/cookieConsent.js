/* The cookie banner records one choice: the visitor accepted the notice.
   The key carries a version so a later notice can ask again without guessing
   what an older value meant. Storage access is guarded because a browser can
   block localStorage or throw when it is read. */

export const COOKIE_CONSENT_KEY = "sbd:cookie-consent:v1";
export const COOKIE_CONSENT_VALUE = "accepted";

function storageTarget(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export function hasCookieConsent(storage) {
  try {
    return storageTarget(storage)?.getItem(COOKIE_CONSENT_KEY) === COOKIE_CONSENT_VALUE;
  } catch {
    return false;
  }
}

export function saveCookieConsent(storage) {
  try {
    const target = storageTarget(storage);
    if (!target) return false;
    target.setItem(COOKIE_CONSENT_KEY, COOKIE_CONSENT_VALUE);
    return true;
  } catch {
    return false;
  }
}
