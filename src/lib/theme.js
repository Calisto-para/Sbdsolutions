/* Light / dark theme.
 *
 * The choice is per browser, not per account, so it lives in localStorage and
 * never touches the database. When the visitor has not chosen, the device
 * setting decides (prefers-color-scheme).
 *
 * The first paint is handled by a tiny inline script in index.html and
 * offline.html; this module keeps the page in step after that.
 */
import { useEffect, useState } from "react";

export const THEME_KEY = "sbd:theme";

export function themePreference() {
  try {
    const value = window.localStorage.getItem(THEME_KEY);
    return value === "dark" || value === "light" ? value : "device";
  } catch {
    /* Private mode: fall back to the device setting. */
    return "device";
  }
}

export function deviceTheme() {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function resolvedTheme(preference = themePreference()) {
  return preference === "device" ? deviceTheme() : preference;
}

export function applyTheme(theme) {
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  root.style.colorScheme = theme;
}

/* An explicit choice is always stored, so it wins over the device setting on
   every later page and visit. */
export function setTheme(theme) {
  const next = theme === "dark" ? "dark" : "light";
  try {
    window.localStorage.setItem(THEME_KEY, next);
  } catch {
    /* The page still changes; only remembering is unavailable. */
  }
  applyTheme(next);
  window.dispatchEvent(new CustomEvent("sbd:theme", { detail: { theme: next } }));
}

export function useTheme() {
  const [theme, setThemeState] = useState(() => {
    if (typeof document === "undefined") return "light";
    return document.documentElement.getAttribute("data-theme") || resolvedTheme();
  });

  useEffect(() => {
    const sync = () => setThemeState(resolvedTheme());
    window.addEventListener("sbd:theme", sync);
    window.addEventListener("storage", sync);
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener?.("change", sync);
    return () => {
      window.removeEventListener("sbd:theme", sync);
      window.removeEventListener("storage", sync);
      media.removeEventListener?.("change", sync);
    };
  }, []);

  const toggle = () => setTheme(resolvedTheme() === "dark" ? "light" : "dark");

  return { theme, toggle };
}

/* Follow a change to the device setting only while no explicit choice exists. */
if (typeof window !== "undefined") {
  applyTheme(resolvedTheme());
  try {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
      if (themePreference() === "device") applyTheme(deviceTheme());
    });
  } catch {
    /* No media query support: the stored or light theme stays. */
  }
  window.addEventListener("storage", (event) => {
    if (event.key === THEME_KEY) applyTheme(resolvedTheme());
  });
}
