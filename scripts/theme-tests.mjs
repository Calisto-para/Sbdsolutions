/* Light / dark theme checks.
 *
 * Proves the four things the theme work promised, without a browser:
 *   1. the theme attribute is set before first paint (an inline head script,
 *      before any stylesheet or app script);
 *   2. the switch exists on public pages, in the customer dashboard, the
 *      staff workspace and the operator area;
 *   3. a stored choice wins over the device setting, and with no choice the
 *      device setting decides;
 *   4. light mode output is unchanged: the light design tokens are the same
 *      values as before, and every dark rule is scoped to the dark theme.
 *
 * Run: node scripts/theme-tests.mjs
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = process.cwd();
let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

/* ------------------------------------------------------------------ */
/* 1. Theme before first paint                                          */
/* ------------------------------------------------------------------ */
const shell = read("src/index.html");
const head = shell.slice(0, shell.indexOf("</head>"));
const themeScriptAt = head.search(/<script>\s*\/\* Theme before first paint/);
const appScriptAt = shell.search(/<script type="module"/);

check("index.html sets the theme inside <head>", themeScriptAt > -1);
check(
  "the theme script runs before the app bundle",
  themeScriptAt > -1 && appScriptAt > themeScriptAt,
  `theme at ${themeScriptAt}, app at ${appScriptAt}`
);
check(
  "the theme script is synchronous (no defer, async or module)",
  /<script>\s*\/\* Theme before first paint/.test(head),
  "must be a plain inline <script>"
);

const builtShellPath = path.join(ROOT, "dist/index.html");
const builtShell = fs.existsSync(builtShellPath) ? fs.readFileSync(builtShellPath, "utf8") : "";
if (builtShell) {
  const builtHead = builtShell.slice(0, builtShell.indexOf("</head>"));
  const builtTheme = builtHead.search(/data-theme/);
  const builtCss = builtHead.search(/<link rel="stylesheet"/);
  const builtApp = builtHead.search(/<script type="module"/);
  check(
    "built shell keeps the theme script before the CSS and the app",
    builtTheme > -1 && builtCss > builtTheme && builtApp > builtTheme,
    `theme ${builtTheme}, css ${builtCss}, app ${builtApp}`
  );
}

const offline = read("offline.html");
check(
  "offline page sets the theme before its own styles paint",
  /<script>[\s\S]*?data-theme[\s\S]*?<\/script>\s*<style>/.test(offline)
);
check("offline page has dark rules", /:root\[data-theme="dark"\] body/.test(offline));

/* ------------------------------------------------------------------ */
/* 2. The switch exists everywhere it should                            */
/* ------------------------------------------------------------------ */
const header = read("src/components/Header.jsx");
const layout = read("src/components/Layout.jsx");
const app = read("src/App.jsx");
const dashboard = read("src/pages/dashboard/Dashboard.jsx");
const staff = read("src/pages/staff/StaffDashboard.jsx");
const admin = read("src/pages/admin/Admin.jsx");
const authShell = read("src/components/auth/AuthShell.jsx");
const adminSignIn = read("src/pages/admin/AdminSignIn.jsx");
const toggle = read("src/components/ThemeToggle.jsx");

check("public header renders the theme switch", /import ThemeToggle/.test(header) && /<ThemeToggle \/>/.test(header));
check("public pages use the header (Layout)", /<Header \/>/.test(layout) && /element=\{<Layout \/>\}/.test(app));
check(
  "dashboard header renders the theme switch",
  /import ThemeToggle/.test(dashboard) && /<ThemeToggle \/>/.test(dashboard)
);
check("staff header renders the theme switch", /import ThemeToggle/.test(staff) && /<ThemeToggle \/>/.test(staff));
check("admin header renders the theme switch", /import ThemeToggle/.test(admin) && /<ThemeToggle \/>/.test(admin));
check(
  "login, register and password pages render the switch",
  /import ThemeToggle/.test(authShell) && /<ThemeToggle/.test(authShell)
);
check("operator sign-in renders the switch", /import ThemeToggle/.test(adminSignIn) && /<ThemeToggle/.test(adminSignIn));
check(
  "the switch is one button with a sun/moon icon and a spoken label",
  /type="button"/.test(toggle) && /aria-label=\{label\}/.test(toggle) && /<svg/.test(toggle) && /onClick=\{toggle\}/.test(toggle)
);

/* ------------------------------------------------------------------ */
/* 3. Stored choice beats the device setting                            */
/* ------------------------------------------------------------------ */
const inlineTheme = (shell.match(/<script>\s*(\/\* Theme before first paint[\s\S]*?)<\/script>/) || [])[1] || "";

function runInlineTheme({ stored, prefersDark }) {
  const root = {
    attrs: {},
    style: {},
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
  };
  const sandbox = {
    console,
    localStorage: { getItem: (key) => (key === "sbd:theme" ? stored : null) },
    window: {
      matchMedia: (query) => ({ matches: /dark/.test(query) ? prefersDark : !prefersDark }),
    },
    document: { documentElement: root },
  };
  vm.createContext(sandbox);
  vm.runInContext(inlineTheme, sandbox);
  return root;
}

if (!inlineTheme) {
  check("the inline theme script can be read", false);
} else {
  const noChoiceDarkDevice = runInlineTheme({ stored: null, prefersDark: true });
  const noChoiceLightDevice = runInlineTheme({ stored: null, prefersDark: false });
  const storedLightDarkDevice = runInlineTheme({ stored: "light", prefersDark: true });
  const storedDarkLightDevice = runInlineTheme({ stored: "dark", prefersDark: false });

  check("first visit follows a dark device setting", noChoiceDarkDevice.attrs["data-theme"] === "dark");
  check("first visit follows a light device setting", noChoiceLightDevice.attrs["data-theme"] === "light");
  check(
    "a stored light choice wins over a dark device",
    storedLightDarkDevice.attrs["data-theme"] === "light",
    String(storedLightDarkDevice.attrs["data-theme"])
  );
  check(
    "a stored dark choice wins over a light device",
    storedDarkLightDevice.attrs["data-theme"] === "dark",
    String(storedDarkLightDevice.attrs["data-theme"])
  );
  check(
    "the theme attribute and color-scheme are both set before paint",
    storedDarkLightDevice.attrs["data-theme"] === "dark" && storedDarkLightDevice.style.colorScheme === "dark"
  );
}

const themeModule = read("src/lib/theme.js");
check(
  "an explicit choice is written to the browser and reused",
  /localStorage\.setItem\(THEME_KEY, next\)/.test(themeModule) && /THEME_KEY = "sbd:theme"/.test(themeModule)
);
check(
  "a device change is only followed while no explicit choice exists",
  /themePreference\(\) === "device"\) applyTheme\(deviceTheme\(\)\)/.test(themeModule)
);

/* ------------------------------------------------------------------ */
/* 4. Light mode output is unchanged                                    */
/* ------------------------------------------------------------------ */
const styles = read("styles.css");
const rootBlock = (styles.match(/:root\s*\{([\s\S]*?)\}/) || [])[1] || "";
const LIGHT_TOKENS = {
  "--ink": "#0a1a33",
  "--ink-2": "#0e2445",
  "--ink-3": "#16325c",
  "--text": "#16233a",
  "--muted": "#5a6b85",
  "--muted-light": "#8493a8",
  "--paper": "#ffffff",
  "--surface": "#f5f8fd",
  "--line": "#e4eaf4",
  "--line-strong": "#cfdaea",
  "--accent": "#1a56f0",
  "--accent-dark": "#0f3ecb",
  "--accent-soft": "#edf2ff",
  "--violet": "#6d5cf5",
  "--violet-soft": "#f1efff",
  "--cyan": "#14b8cc",
  "--cyan-soft": "#e8fafb",
  "--silver": "#c9d3e2",
};
for (const [token, value] of Object.entries(LIGHT_TOKENS)) {
  const found = rootBlock.match(new RegExp(`${token}\\s*:\\s*([^;]+);`));
  check(`light token ${token} is unchanged`, Boolean(found) && found[1].trim().toLowerCase() === value, found?.[1]?.trim());
}
check("light body still paints the white paper", /background:\s*var\(--paper\)/.test(styles));

const brand = read("src/brand-2026.css");
const brandRoot = (brand.match(/:root\s*\{([\s\S]*?)\}/) || [])[1] || "";
for (const [token, value] of Object.entries({
  "--brand-blue": "#1a56f0",
  "--brand-navy": "#08182f",
  "--brand-body": "#465a76",
  "--brand-line": "#e3eaf6",
  "--brand-tint": "#f6f9fe",
})) {
  const found = brandRoot.match(new RegExp(`${token}\\s*:\\s*([^;]+);`));
  check(`light brand token ${token} is unchanged`, Boolean(found) && found[1].trim().toLowerCase() === value, found?.[1]?.trim());
}

const home = read("src/home-v2.css");
for (const [token, value] of Object.entries({
  "--hm-body": "#465a76",
  "--hm-blue": "#1a56f0",
  "--hm-tint": "#f6f9fe",
})) {
  const found = home.match(new RegExp(`${token}\\s*:\\s*([^;]+);`));
  check(`light homepage token ${token} is unchanged`, Boolean(found) && found[1].trim().toLowerCase() === value, found?.[1]?.trim());
}

/* Every dark rule must be scoped, so nothing leaks into the light pages. */
const darkCss = read("src/dark-mode.css");
const rules = [...darkCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((match) => match[1].trim())
  .filter((selector) => selector && !selector.startsWith("@") && !selector.startsWith("/*"));
const unscoped = rules.filter((selector) => !selector.includes(':root[data-theme="dark"]'));
check("no dark rule is unscoped (light pages cannot change)", unscoped.length === 0, unscoped.slice(0, 3).join(" | "));

check(
  "light values are not re-declared inside the dark file",
  !/(^|[^-])--paper\s*:\s*#ffffff/i.test(darkCss) && !/--text\s*:\s*#16233a/i.test(darkCss)
);

/* ------------------------------------------------------------------ */
/* 5. Dark mode covers the whole site                                   */
/* ------------------------------------------------------------------ */
const COVERAGE = {
  "site header": '.site-header',
  "site footer": '.site-footer',
  "marketing cards": '.form-card',
  "pricing panels": '.price-panel',
  "dashboard shell": '.dash-side',
  "dashboard panels": '.stat-card',
  "tables": '.table-wrap',
  "modals": '.modal',
  "status pills": '.admin-pill',
  "forms and inputs": '.field input',
  "notification centre": '.notification-list li',
  "unified inbox": '.live-shell',
  "auth pages": '.auth-card',
  "PWA install": '.pwa-banner',
  "logo plate": '.brand-logo:not(.brand-logo--light)',
};
for (const [label, selector] of Object.entries(COVERAGE)) {
  check(`dark mode styles the ${label}`, darkCss.includes(selector));
}
check("dark palette keeps the brand navy", /--paper:\s*#08182f/.test(darkCss));
check("dark accent stays in the brand blue family", /--accent:\s*#7aa4ff/.test(darkCss) && /#2f6bff/.test(darkCss));

const widget = read("server/widget-embed.js");
check("support chat widget has dark rules", /\[data-theme=dark\] \.sbdw-panel/.test(widget));

console.log("");
console.log(failures === 0 ? "ALL THEME CHECKS PASSED" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
