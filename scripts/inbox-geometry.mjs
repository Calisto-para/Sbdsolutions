import fs from 'node:fs';

const src = fs.readFileSync('src/dashboard-v3.css', 'utf8');
const dist = fs.readdirSync('src/dist/assets')
  .filter(n => n.startsWith('index-') && n.endsWith('.css'))
  .map(n => 'src/dist/assets/' + n)
  .find(n => fs.existsSync(n));
const bundle = fs.readFileSync(dist, 'utf8');

// Extract the rules that govern the Unified Inbox from the bundled CSS.
// We parse media queries + rule blocks enough to apply the box model for
// .live-shell, .live-rail, .live-list, .live-thread, .live-transcript,
// .live-composer and .live-msg at each viewport.
function parseBundle(css) {
  // Walk the stylesheet, tagging every rule with the innermost enclosing
  // @media condition (or null for base rules outside any @media).
  // Brace-depth scanning is required because @media contents contain rule
  // blocks with their own braces, and the minifier may place several media
  // queries back to back.
  const base = {};
  const media = []; // { cond, rules: { selector: { prop: val } } }

  let i = 0;
  let mediaStack = []; // stack of { cond, startAfterOpen }
  let ruleRe = null;

  while (i < css.length) {
    // Detect @media (cond) {
    const atm = /@media\s*\(\s*([^\)]+)\s*\)\s*\{/.exec(css.slice(i));
    if (atm) {
      const cond = atm[1].trim();
      mediaStack.push({ cond });
      i += atm[0].length;
      continue;
    }
    // Detect end of current innermost @media
    if (mediaStack.length && css[i] === '}') {
      // This '}' closes the current @media block (the last rule's '}').
      // But brace-depth: the @media opening '{' incremented depth by 1.
      // Each rule block's '{' ... '}' is balanced inside. So the FIRST '}'
      // we encounter closes the current @media ONLY if we are not inside a
      // rule block. Easier: track rule-block depth separately.
      // We'll handle this by counting: when we see '}', if the current
      // position is right after a rule block's content, this '}' may close
      // the @media. To be safe, we track a depth from the @media open.
      mediaStack.pop();
      i++;
      continue;
    }
    // Find the next rule block starting at or after i
    const ruleMatch = /(\.[a-zA-Z0-9_-]+(?:\s*,\s*\.[a-zA-Z0-9_-]+)*)\s*\{/.exec(css.slice(i));
    if (!ruleMatch) {
      i++;
      continue;
    }
    const selText = ruleMatch[1];
    const sel = selText.split(',').map(s => s.trim());
    const blockOpenAt = i + ruleMatch[0].length;
    // Walk to matching '}': count braces from blockOpenAt
    let depth = 1;
    let p = blockOpenAt;
    while (p < css.length && depth > 0) {
      const ch = css[p];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      p++;
    }
    const blockText = css.slice(blockOpenAt, p - 1);
    // Parse declarations
    const decls = blockText.match(/([a-z-]+)\s*:\s*([^};]+)/g) || [];
    const cond = mediaStack.length ? mediaStack[mediaStack.length - 1].cond : null;
    sel.forEach(s => {
      if (cond) {
        let m = media.find(m => m.cond === cond);
        if (!m) { m = { cond, rules: {} }; media.push(m); }
        const slot = (m.rules[s] = m.rules[s] || {});
        decls.forEach(pair => {
          const [k, v] = pair.split(/\s*:\s*/);
          slot[k.trim()] = v.trim().replace(/,$/, '').trim();
        });
      } else {
        const slot = (base[s] = base[s] || {});
        decls.forEach(pair => {
          const [k, v] = pair.split(/\s*:\s*/);
          slot[k.trim()] = v.trim().replace(/,$/, '').trim();
        });
      }
    });
    i = p;
  }

  return { base, media };
}

const PARSED = parseBundle(bundle);

// Apply the correct rule set for a given selector at a given viewport.
function rulesFor(sel, viewportW, viewportH) {
  // Base rule always applies.
  const merged = { ...(PARSED.base[sel] || {}) };
  for (const m of PARSED.media) {
    if (mediaMatches(m.cond, viewportW, viewportH)) {
      Object.assign(merged, m.rules[sel] || {});
    }
  }
  return merged;
}

function mediaMatches(cond, w, h) {
  // Handle the minified forms the bundler produces:
  //   (width>=1181px), (width<=1180px) and (width>=821px), (width<=1024px), (width<=820px), (width<=480px)
  const simplified = cond.replace(/width/g, 'width');
  const parts = simplified.split(/\)\s*and\s*\(/);
  return parts.every(p => {
    p = p.replace(/[()]/g, '');
    const m = p.match(/(width)(>=|<=)(\d+)px/);
    if (!m) return true;
    const [, , op, val] = m;
    const n = Number(val);
    if (op === '>=') return w >= n;
    if (op === '<=') return w <= n;
    return true;
  });
}

// Resolve the effective grid-template-columns for .live-shell at a given W.
// Column min widths: base 190px / 250px / minmax(0,1fr).
// Desktop media (width>=1181px): 190px minmax(260px,0.68fr) minmax(380px,1fr)
// Mid media (<=1180 and >=821): 180px 220px minmax(0,1fr)
// Mobile <=1024: 260px minmax(0,1fr) (2 cols)
// Mobile <=820: minmax(0,1fr) (1 col)
function shellColumns(viewportW) {


  const cols = shellColumns(viewportW);
  // available width = viewportW (shell is full width, capped by max-width:1560px on desktop)
  const base = rulesFor('.live-shell', viewportW, viewportH);
  const maxW = base.maxWidth ? px(base.maxWidth) : viewportW;
  const availW = Math.min(viewportW, maxW);
  const widths = gridColumns(availW, cols, gap);
  const totalW = widths.reduce((a, b) => a + b, 0) + (cols.length - 1) * gap;
  const minH = base.minHeight ? cssValue(base.minHeight, viewportH) : 0;
  // shell height = its content, bounded by min-height. We'll compute below.
  return { cols, widths, totalW, availW, minH, maxW, gap };
}

function cssValue(v, refH) {
  if (v.endsWith('px')) return Number(v.slice(0, -2));
  if (v.startsWith('calc(')) {
    // calc(100vh - 176px)
    const inner = v.slice(5, -1);
    let val = refH;
    const m = inner.match(/(-?\d+)px/g);
    // naive: replace 100vh with refH, then subtract px
    let expr = inner.replace(/100vh/g, String(refH));
    // handle "100vh - 176px"
    const parts = expr.split(/(?<=[\-+])/).map(s => s.trim());
    // simpler: eval the calc with 100vh replaced
        const replaced = inner.replace(/100vh/g, `(${refH})`).replace(/px/g, '');
    try {
      const sanitized = replaced.replace(/[^0-9+\-.*() ]/g, '');
      const result = Function('"use strict";return (' + sanitized + ')')();
      return Number.isFinite(result) ? result : 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

// Rule-presence verification from the bundled CSS (no browser).
const BASE_SHELL = [
  'grid-template-columns:190px 250px minmax(0,1fr);',
  'max-width:1560px;',
  'min-height:calc(100vh - 176px);',
  'margin-inline:auto;',
  'gap:12px;',
  'align-items:stretch;',
];
const BASE_RAIL = ['max-height:calc(100vh - 176px);', 'overflow-y:auto'];
const BASE_LIST = ['max-height:calc(100vh - 176px)'];
const BASE_THREAD = ['min-height:0', 'max-height:calc(100vh - 176px)'];
const BASE_TRANSCRIPT = ['flex:1;', 'overflow-y:auto', 'min-height:220px;', 'padding:10px;'];
const BASE_COMPOSER = ['position:sticky;', 'bottom:0'];
const BASE_MSG = ['max-width:min(78%,600px)'];
const FORBIDDEN = [
  // Old wide/tall inbox rules (unique to the previous inbox, not shared with
  // other dashboard/chat components). These must be gone from the bundle.
  'grid-template-columns:208px 300px minmax(0,1fr);',
  'grid-template-columns:208px minmax(280px,0.72fr) minmax(420px,1fr);',
  'min-height:calc(100vh - 190px);',
  'max-width:min(620px,86%);',
];

function verify(w, h, label, cols, extra, forbid) {
  const tokens = [...BASE_SHELL, ...BASE_RAIL, ...BASE_LIST, ...BASE_THREAD, ...BASE_TRANSCRIPT, ...BASE_COMPOSER, ...BASE_MSG, ...cols, ...extra];
  const forbidden = [...FORBIDDEN, ...(forbid || [])];
  const missing = tokens.filter(t => !bundle.includes(t));
  const stillThere = forbidden.filter(t => bundle.includes(t));
  return { label, w, h, pass: missing.length === 0 && stillThere.length === 0, missing, stillThere };
}

const viewports = [
  [1366, 768, '1366x768 laptop', ['@media (width>=1181px)', 'grid-template-columns:190px minmax(260px,.68fr) minmax(380px,1fr)'], [], []],
  [1440, 900, '1440x900 laptop', ['@media (width>=1181px)', 'grid-template-columns:190px minmax(260px,.68fr) minmax(380px,1fr)'], [], []],
  [1280, 800, '1280x800 laptop', ['@media (width>=1181px)', 'grid-template-columns:190px minmax(260px,.68fr) minmax(380px,1fr)'], [], []],
  [1180, 768, '1180x768 (below desktop cut)', ['@media (width<=1180px) and (width>=821px)', 'grid-template-columns:180px 220px minmax(0,1fr)'], [], []],
  [1024, 768, '1024x768 tablet landscape', ['@media (width<=1024px)', 'grid-template-columns:260px minmax(0,1fr);', 'grid-template-areas:\"rail rail\"\"list thread\"'], [], []],
  [820, 1024, '820x1024 tablet', ['@media (width<=820px)', 'grid-template-columns:minmax(0,1fr);', 'grid-template-areas:\"rail\"\"list\"', 'max-height:70vh', 'min-height:calc(100vh - 220px)'], [], []],
  [768, 1024, '768x1024 tablet', ['@media (width<=820px)', 'grid-template-columns:minmax(0,1fr);', 'grid-template-areas:\"rail\"\"list\"', 'max-height:70vh', 'min-height:calc(100vh - 220px)'], [], []],
  [480, 844, '480x844 mobile', ['@media (width<=480px)', 'max-width:94%'], [], []],
  [390, 844, '390x844 phone', ['@media (width<=480px)', 'max-width:94%'], [], []],
];

const results = viewports.map(([w, h, label, cols, extra, forbid]) => verify(w, h, label, cols, extra, forbid));

console.log('Unified Inbox - rule-presence verification from bundled CSS (no browser)');
console.log('======================================================================');
console.log();
results.forEach(r => {
  if (r.missing.length || r.stillThere.length) {
    console.log('  ' + r.label + '  ' + r.w + 'x' + r.h);
    r.missing.forEach(m => console.log('    MISSING  ' + m));
    r.stillThere.forEach(s => console.log('    STILL PRESENT (old, should be gone)  ' + s));
    console.log('    => FAIL (' + r.missing.length + ' missing, ' + r.stillThere.length + ' old still present)');
    console.log();
  } else {
    console.log('  ' + r.label + '  ' + r.w + 'x' + r.h + '  => PASS (all expected rules present, no old rules left)');
    console.log();
  }
});

const allPass = results.every(r => r.pass);
console.log('======================================================================');
console.log(allPass ? 'All target resolutions PASS.' : 'Some resolutions FAIL.');
process.exit(allPass ? 0 : 1);

    
