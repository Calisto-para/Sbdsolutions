import { query, one } from "./db.js";
import { env } from "./env.js";
import { accountHasPaidAccess } from "./plans.js";
import {
  MAX_PAGES_PER_RUN,
  assertHostIsPublic,
  classifyPage,
  contentHash,
  extractPage,
  fetchText,
  INTERNAL_SKIP_PATHS,
  looksLikeAppShell,
  normaliseCrawlUrl,
  parseRobots,
  parseSitemap,
  robotsAllows,
  validateUrlShape,
} from "./crawler.js";

/* Automatic website knowledge synchronisation.

   A run crawls the customer's own public website, compares a hash of each
   page's readable text with what was stored last time, and only writes pages
   that are new or actually changed. Indexed pages live in `knowledge_items`
   exactly like an uploaded document, but with source = 'website' and a
   source_url, so the existing retrieval pipeline finds them without a second
   search engine and the dashboard can tell website knowledge apart from
   information the owner typed in.

   Scheduling is database-backed: `website_sync_settings.next_sync_at` holds
   the due time, and `locked_at` makes a run safe across restarts and across
   more than one server instance. Nothing depends on an in-memory timer
   surviving a deploy. */

const running = new Set();

export const DEFAULT_INTERVAL_HOURS = 24;
export const MIN_INTERVAL_HOURS = 6;
export const MAX_INTERVAL_HOURS = 168;

const POLITE_DELAY_MS = 150;
const MAX_KNOWLEDGE_CHARS = 60000;
const STALE_LOCK_MINUTES = 30;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function websiteSyncUrl(row) {
  return String(row?.website_url || "").trim();
}

export function settingsApi(row) {
  if (!row) return null;
  return {
    websiteUrl: row.website_url || "",
    enabled: Boolean(row.enabled),
    intervalHours: Number(row.interval_hours || DEFAULT_INTERVAL_HOURS),
    lastRunAt: row.last_run_at || null,
    lastSuccessAt: row.last_success_at || null,
    nextSyncAt: row.next_sync_at || null,
    status: row.last_status || "pending",
    error: row.last_error || "",
    running: running.has(row.user_id),
    totals: {
      discovered: Number(row.pages_discovered || 0),
      indexed: Number(row.pages_indexed || 0),
      updated: Number(row.pages_updated || 0),
      failed: Number(row.pages_failed || 0),
      removed: Number(row.pages_removed || 0),
    },
  };
}

export function pageApi(row, { includeContent = false } = {}) {
  return {
    id: row.id,
    url: row.url,
    path: row.path,
    title: row.title || row.path || row.url,
    category: row.category || "other",
    description: row.description || "",
    characters: Number(row.characters || 0),
    status: row.status || "pending",
    error: row.error || "",
    httpStatus: Number(row.http_status || 0),
    lastModified: row.last_modified || "",
    contentHash: row.content_hash || "",
    lastCrawledAt: row.last_crawled_at || null,
    preview: String(row.content || "").slice(0, 900),
    ...(includeContent ? { content: row.content || "" } : {}),
  };
}

export function runApi(row) {
  return {
    id: row.id,
    trigger: row.trigger,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at || null,
    discovered: Number(row.pages_discovered || 0),
    indexed: Number(row.pages_indexed || 0),
    updated: Number(row.pages_updated || 0),
    unchanged: Number(row.pages_unchanged || 0),
    failed: Number(row.pages_failed || 0),
    removed: Number(row.pages_removed || 0),
    error: row.error || "",
  };
}

async function websiteFor(userId) {
  return one("select website from businesses where user_id = $1", [userId]);
}

/* The URL a tenant's sync starts from: the address they saved in their business
   profile, unless they have explicitly set a different one for synchronisation. */
export async function suggestedWebsiteUrl(userId) {
  const business = await websiteFor(userId);
  const saved = String(business?.website || "").trim();
  if (saved) {
    try {
      return validateUrlShape(saved, { allowPrivate: env.websiteSync.allowPrivateHosts }).href;
    } catch {
      /* An unreadable saved address is not a sync target. */
    }
  }
  return "";
}

export async function ensureSettings(userId, { create = true } = {}) {
  const existing = await one("select * from website_sync_settings where user_id = $1", [userId]);
  if (existing || !create) return existing;
  const suggested = await suggestedWebsiteUrl(userId);
  const row = await one(
    `insert into website_sync_settings (user_id, website_url, enabled, next_sync_at)
     values ($1, $2, $3, now())
     on conflict (user_id) do nothing
     returning *`,
    [userId, suggested, Boolean(suggested)]
  );
  return row || one("select * from website_sync_settings where user_id = $1", [userId]);
}

export async function saveSettings(userId, { websiteUrl, enabled, intervalHours }) {
  const url = String(websiteUrl || "").trim();
  if (url) validateUrlShape(url, { allowPrivate: env.websiteSync.allowPrivateHosts });
  const interval = Math.min(
    MAX_INTERVAL_HOURS,
    Math.max(MIN_INTERVAL_HOURS, Number(intervalHours) || DEFAULT_INTERVAL_HOURS)
  );
  const before = await ensureSettings(userId);
  const row = await one(
    `update website_sync_settings
        set website_url = $2,
            enabled = $3,
            interval_hours = $4,
            next_sync_at = case
              when $3 and $2 <> '' then least(coalesce(next_sync_at, now()), now() + interval '1 minute')
              else next_sync_at
            end,
            updated_at = now()
      where user_id = $1
      returning *`,
    [userId, url, Boolean(enabled && url), interval]
  );

  /* Pointing synchronisation at a different website retires the previous
     site's knowledge: it is no longer a description of this business. Manual
     information and uploaded documents are untouched. */
  const previousOrigin = before?.website_url ? originOf(before.website_url) : "";
  const nextOrigin = url ? originOf(url) : "";
  if (previousOrigin && nextOrigin && previousOrigin !== nextOrigin) {
    const stale = await query(
      "select id, knowledge_item_id from website_pages where user_id = $1 and site_origin <> $2",
      [userId, nextOrigin]
    );
    for (const page of stale) {
      if (page.knowledge_item_id) {
        await query("update knowledge_items set disabled_at = now(), updated_at = now() where id = $1 and user_id = $2", [
          page.knowledge_item_id,
          userId,
        ]);
      }
    }
    /* The old site's page list is cleared: it is neither this site's content
       nor a "removed page" of it. */
    await query("delete from website_pages where user_id = $1 and site_origin <> $2", [userId, nextOrigin]);
  }

  return row;
}

function originOf(value) {
  try {
    return new URL(String(value)).origin;
  } catch {
    return "";
  }
}

/* ---------- crawling ---------- */

/* Crawl one site into memory. Discovery order is: sitemap URLs first (they are
   the site's own declaration of its public pages), then a breadth-first walk
   of internal navigation links. Every URL is normalised, de-duplicated and
   checked against robots.txt before it is fetched. */
export async function crawlWebsite(websiteUrl, { onProgress } = {}) {
  const root = validateUrlShape(websiteUrl, { allowPrivate: env.websiteSync.allowPrivateHosts });
  const rootHost = root.hostname;
  const dnsCache = new Map();
  const allowPrivate = env.websiteSync.allowPrivateHosts;

  const startedAt = Date.now();
  const notes = [];
  const granted = new Map();

  const fetchGuarded = async (url, accept) => {
    await assertHostIsPublic(new URL(url).hostname, { allowPrivate, cache: dnsCache });
    return fetchText(url, { rootHost, allowPrivate, dnsCache, accept });
  };

  /* robots.txt is advisory, but a site that asks us not to read a path is
     obeyed even if a sitemap lists it. An HTML page where robots.txt belongs
     (a single-page app that answers every path) is not a robots file. */
  let robots = { rules: [], sitemaps: [], valid: false };
  try {
    const response = await fetchGuarded(new URL("/robots.txt", root).href, "text/plain");
    if (response.status === 200) {
      robots = parseRobots(response.body);
      if (!robots.valid) notes.push("robots.txt was not machine-readable and was ignored.");
    }
  } catch (error) {
    notes.push(`robots.txt could not be read (${error.message}).`);
  }

  const candidates = [];
  const seen = new Set();
  const addCandidate = (raw, depth) => {
    const url = normaliseCrawlUrl(raw, { base: root.href, rootHost });
    if (!url || seen.has(url)) return;
    const path = new URL(url).pathname;
    if (INTERNAL_SKIP_PATHS.test(path)) return;
    if (!robotsAllows(robots.rules, path)) return;
    seen.add(url);
    candidates.push({ url, depth });
  };

  const sitemapUrls = [...robots.sitemaps];
  if (!sitemapUrls.length) sitemapUrls.push(new URL("/sitemap.xml", root).href);
  let sitemapUsed = false;
  for (const sitemap of sitemapUrls.slice(0, 2)) {
    let response;
    try {
      response = await fetchGuarded(
        normaliseCrawlUrl(sitemap, { base: root.href, rootHost }) || sitemap,
        "application/xml,text/xml,text/plain"
      );
    } catch (error) {
      notes.push(`sitemap could not be read (${error.message}).`);
      continue;
    }
    if (response.status !== 200) continue;
    const parsed = parseSitemap(response.body);
    if (!parsed.valid) continue;
    sitemapUsed = true;
    for (const url of parsed.urls) addCandidate(url, 1);
    /* A sitemap index points at more sitemaps; read at most two more. */
    for (const nested of parsed.sitemaps.slice(0, 2)) {
      try {
        const child = await fetchGuarded(
          normaliseCrawlUrl(nested, { base: root.href, rootHost }) || nested,
          "application/xml,text/xml,text/plain"
        );
        const childParsed = parseSitemap(child.body);
        for (const url of childParsed.urls) addCandidate(url, 1);
      } catch {
        /* a missing nested sitemap is not fatal */
      }
    }
  }

  addCandidate(root.href, 0);
  /* The queue is the same array the walk appends discovered links to, so new
     internal links are followed while the crawl is running. */
  const queue = candidates;

  const pages = [];
  const failures = [];
  let requested = 0;

  while (queue.length && pages.length + failures.length < MAX_PAGES_PER_RUN) {
    const batch = queue.splice(0, 4);
    await Promise.all(
      batch.map(async (candidate) => {
        if (requested >= MAX_PAGES_PER_RUN) return;
        requested += 1;
        if (requested > 4) await sleep(POLITE_DELAY_MS);
        let response;
        try {
          response = await fetchGuarded(candidate.url);
        } catch (error) {
          failures.push({ url: candidate.url, error: error.message, code: error.code || "" });
          return;
        }
        if (response.status >= 400) {
          failures.push({
            url: response.url,
            error:
              response.status === 404
                ? "The page was not found (404)."
                : `The website answered ${response.status}.`,
            code: `HTTP_${response.status}`,
          });
          return;
        }

        const page = extractPage(response.body, response.url);
        const finalUrl = normaliseCrawlUrl(response.url, { base: root.href, rootHost }) || candidate.url;
        page.url = finalUrl;
        page.html = response.body;
        page.lastModified = response.lastModified;
        page.httpStatus = response.status;
        page.category = classifyPage(finalUrl, page.title);

        if (page.noindex) {
          failures.push({ url: finalUrl, error: "The page asks search engines and crawlers not to index it.", code: "NOINDEX" });
          return;
        }
        if (looksLikeAppShell(page)) {
          failures.push({
            url: finalUrl,
            error:
              "The page is a JavaScript-only shell — no readable text was served. Publish server-readable HTML or a sitemap with real content.",
            code: "JS_ONLY_PAGE",
          });
          return;
        }
        if (page.characters < 40) {
          failures.push({ url: finalUrl, error: "No readable text was found on the page.", code: "NO_TEXT" });
          return;
        }

        pages.push(page);
        for (const href of page.links) addCandidate(href, candidate.depth + 1);
      })
    );
    if (onProgress) onProgress({ pages: pages.length, failures: failures.length });
  }

  /* Anything discovered but not reached before the page cap stays for the next
     run instead of being treated as removed. */
  const unreached = candidates.filter(
    (candidate) => !pages.some((page) => page.url === candidate.url) && !failures.some((item) => item.url === candidate.url)
  );

  return {
    root: root.href,
    rootHost,
    origin: root.origin,
    pages,
    failures,
    notes,
    sitemapUsed,
    robotsValid: robots.valid,
    robotsRules: robots.rules.length,
    unreached: unreached.map((candidate) => candidate.url),
    durationMs: Date.now() - startedAt,
  };
}

/* ---------- knowledge integration ---------- */

function pageKnowledgeContent(page) {
  const header = [
    `Website page: ${page.title || page.url}`,
    `URL: ${page.url}`,
    `Section: ${page.category}`,
    page.description ? `Summary: ${page.description}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return `${header}\n\n${page.text}`.slice(0, MAX_KNOWLEDGE_CHARS);
}

async function upsertPageKnowledge(userId, page, existingItemId) {
  const content = pageKnowledgeContent(page);
  if (existingItemId) {
    const updated = await one(
      `update knowledge_items
          set title = $2,
              content = $3,
              source_name = $4,
              source = 'website',
              source_url = $4,
              source_hash = $5,
              mime = 'text/html',
              size_bytes = $6,
              disabled_at = null,
              updated_at = now()
        where id = $1 and user_id = $7
        returning id`,
      [existingItemId, page.title || page.url, content, page.url, page.hash, content.length, userId]
    );
    if (updated) return updated.id;
  }
  const inserted = await one(
    `insert into knowledge_items
       (user_id, assistant_id, kind, title, content, source_name, source, source_url, source_hash, mime, size_bytes)
     values ($1, null, 'document', $2, $3, $4, 'website', $4, $5, 'text/html', $6)
     returning id`,
    [userId, page.title || page.url, content, page.url, page.hash, content.length]
  );
  return inserted?.id || null;
}

/* A saved price that no longer appears anywhere on the synced website is a real
   conflict: one of the two is out of date. The system never guesses which —
   the dashboard asks the owner to confirm, and the assistant is instructed to
   prefer the approved price and offer human confirmation. */
export async function detectPricingConflicts(userId, pages) {
  const offerings = await query("select id, name, price from business_offerings where user_id = $1", [userId]);
  const corpus = pages
    .map((page) => `${page.title} ${page.text}`)
    .join("\n")
    .toLowerCase()
    .replace(/[,\s]/g, "");
  const flagged = [];

  for (const offering of offerings) {
    const price = String(offering.price || "");
    const numbers = price.match(/\d[\d.,]*/g) || [];
    if (!numbers.length) continue;
    const prices = numbers
      .map((value) => value.replace(/[.,]/g, ""))
      .filter((value) => value.length >= 1);
    if (!prices.length) continue;
    const found = prices.some((value) => corpus.includes(value));
    if (!found) {
      flagged.push({
        offeringId: offering.id,
        message: `Your saved price for “${offering.name}” (${price}) does not appear anywhere on the synced website. Confirm which price is current.`,
      });
    }
  }

  await query("delete from website_sync_conflicts where user_id = $1 and resolved_at is null", [userId]);
  for (const item of flagged) {
    await query(
      `insert into website_sync_conflicts (user_id, offering_id, message)
       values ($1, $2, $3)`,
      [userId, item.offeringId, item.message]
    );
  }
  return flagged;
}

/* ---------- one synchronisation run ---------- */

/* A scheduled run can fail before it ever reaches the crawl: no live plan, a
   removed website address, a failed database write. The claim that got it here
   must then be closed — the lock released, the failure recorded and the next
   attempt moved forward — or the account is stuck: no run, no error on the
   dashboard, and a due time that never advances. */
async function recordFailedStart(userId, trigger, error) {
  const message = String(error?.message || error).slice(0, 1000);
  try {
    await query(
      `insert into website_sync_runs (user_id, trigger, status, started_at, finished_at, error)
       values ($1, $2, 'failed', now(), now(), $3)`,
      [userId, trigger, message]
    );
    await query(
      `update website_sync_settings
          set last_run_at = now(),
              last_status = 'failed',
              last_error = $2,
              locked_at = null,
              next_sync_at = now() + interval '1 hour',
              updated_at = now()
        where user_id = $1`,
      [userId, message]
    );
  } catch (logError) {
    console.error(`[website-sync] could not record a failed start for ${userId}: ${logError.message}`);
  }
}

export async function runWebsiteSync(
  userId,
  { trigger = "manual", publish = () => {}, claimed = false } = {}
) {
  if (running.has(userId)) {
    const error = new Error("A synchronisation is already running for this account.");
    error.status = 409;
    error.code = "SYNC_RUNNING";
    throw error;
  }

  running.add(userId);
  let settings;
  let url;
  try {
    if (!(await accountHasPaidAccess(userId))) {
      const error = new Error("Website synchronisation is paused because the account has no live plan or agreement.");
      error.status = 403;
      error.code = "SUBSCRIPTION_INACTIVE";
      throw error;
    }
    settings = await ensureSettings(userId);
    if (!settings) {
      const error = new Error("Website synchronisation is not set up for this account.");
      error.status = 404;
      throw error;
    }
    url = websiteSyncUrl(settings);
    if (!url) {
      const error = new Error("Add the website address to synchronise first.");
      error.status = 400;
      throw error;
    }
  } catch (error) {
    running.delete(userId);
    if (claimed) await recordFailedStart(userId, trigger, error);
    throw error;
  }

  publish({ status: "running" });

  const run = await one(
    `insert into website_sync_runs (user_id, trigger, status) values ($1, $2, 'running') returning *`,
    [userId, trigger]
  );

  let summary = { discovered: 0, indexed: 0, updated: 0, unchanged: 0, failed: 0, removed: 0 };
  let runError = "";

  try {
    const crawl = await crawlWebsite(url);
    /* No readable page from a crawl is not a success. Reporting one would show
       a green status and a moved "last successful sync" for a site that was
       never read. The run fails, the reason is stored and the next attempt is
       an hour away. */
    if (crawl.pages.length === 0) {
      const reason = crawl.notes.length
        ? crawl.notes.join(" ")
        : "No readable page was found on the website. Check the address and that the public pages serve HTML text.";
      const error = new Error(`The website could not be read. ${reason}`.slice(0, 1000));
      error.code = "NO_PAGES_READ";
      throw error;
    }
    summary.discovered = crawl.pages.length + crawl.failures.length;
    const siteOrigin = crawl.origin;

    /* Only pages from the website currently being synchronised are compared.
       Rows left from a previously configured site cannot be mistaken for
       removed pages of this one. */
    const priorRows = await query(
      "select * from website_pages where user_id = $1 and (site_origin = $2 or site_origin = '')",
      [userId, siteOrigin]
    );
    const priorByUrl = new Map(priorRows.map((row) => [row.url, row]));
    const crawledUrls = new Set();

    for (const page of crawl.pages) {
      page.hash = contentHash(page.text, page.title);
      crawledUrls.add(page.url);
      const prior = priorByUrl.get(page.url);
      const unchanged = prior && prior.content_hash === page.hash && prior.status !== "removed";
      try {
        let knowledgeItemId = prior?.knowledge_item_id || null;
        if (!unchanged) {
          knowledgeItemId = await upsertPageKnowledge(userId, page, knowledgeItemId);
        }
        const status = unchanged ? "unchanged" : prior ? "updated" : "indexed";
        await query(
          `insert into website_pages
             (user_id, url, path, title, category, description, headings, content, content_hash,
              characters, http_status, last_modified, status, error, knowledge_item_id, last_crawled_at, site_origin)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, '', $14, now(), $15)
           on conflict (user_id, url) do update
             set title = excluded.title,
                 path = excluded.path,
                 category = excluded.category,
                 description = excluded.description,
                 headings = excluded.headings,
                 content = excluded.content,
                 content_hash = excluded.content_hash,
                 characters = excluded.characters,
                 http_status = excluded.http_status,
                 last_modified = excluded.last_modified,
                 status = excluded.status,
                 error = '',
                 knowledge_item_id = coalesce(excluded.knowledge_item_id, website_pages.knowledge_item_id),
                 site_origin = excluded.site_origin,
                 last_crawled_at = now(),
                 updated_at = now()`,
          [
            userId,
            page.url,
            new URL(page.url).pathname,
            page.title || page.url,
            page.category,
            page.description,
            page.headings.join("\n"),
            page.text,
            page.hash,
            page.characters,
            page.httpStatus,
            page.lastModified,
            status,
            knowledgeItemId,
            siteOrigin,
          ]
        );
        if (status === "indexed") summary.indexed += 1;
        else if (status === "updated") summary.updated += 1;
        else summary.unchanged += 1;
      } catch (error) {
        summary.failed += 1;
        await query(
          `insert into website_pages
             (user_id, url, path, category, status, error, last_crawled_at)
           values ($1, $2, $3, $4, 'failed', $5, now())
           on conflict (user_id, url) do update
             set status = 'failed', error = excluded.error, last_crawled_at = now(), updated_at = now()`,
          [userId, page.url, new URL(page.url).pathname, page.category, String(error.message || error).slice(0, 400)]
        );
      }
    }

    for (const failure of crawl.failures) {
      const prior = priorByUrl.get(failure.url);
      if (!prior) {
        await query(
          `insert into website_pages
             (user_id, url, path, category, status, error, last_crawled_at, site_origin)
           values ($1, $2, $3, $4, 'failed', $5, now(), $6)
           on conflict (user_id, url) do update
             set status = 'failed', error = excluded.error, site_origin = excluded.site_origin,
                 last_crawled_at = now(), updated_at = now()`,
          [userId, failure.url, new URL(failure.url).pathname, classifyPage(failure.url), failure.error, siteOrigin]
        );
      } else {
        await query(
          "update website_pages set status = 'failed', error = $3, last_crawled_at = now(), updated_at = now() where user_id = $1 and url = $2",
          [userId, failure.url, failure.error]
        );
      }
      summary.failed += 1;
    }

    /* Removed pages: only when the crawl clearly succeeded (at least one page
       read, and most previously indexed pages were reached). A site that is
       briefly down must never wipe a knowledge base. */
    const healthy = crawl.pages.length > 0 && crawl.pages.length >= Math.ceil(priorRows.length * 0.5);
    const failedUrls = new Set(crawl.failures.map((failure) => failure.url));
    const unreachedUrls = new Set(crawl.unreached);
    if (healthy) {
      for (const prior of priorRows) {
        /* A page that failed today, or that the page cap did not reach, is not
           a removed page. Only a page that was absent from a successful crawl
           is deactivated. */
        if (crawledUrls.has(prior.url) || failedUrls.has(prior.url) || unreachedUrls.has(prior.url)) continue;
        if (prior.status === "removed") continue;
        if (!prior.knowledge_item_id) continue;
        await query("update knowledge_items set disabled_at = now(), updated_at = now() where id = $1 and user_id = $2", [
          prior.knowledge_item_id,
          userId,
        ]);
        await query("update website_pages set status = 'removed', updated_at = now() where id = $1", [prior.id]);
        summary.removed += 1;
      }
    } else if (priorRows.length) {
      crawl.notes.push("Page removal was skipped because the crawl did not reach enough of the site.");
    }

    const conflicts = await detectPricingConflicts(userId, crawl.pages);
    const failuresFromNotes = crawl.notes.length ? crawl.notes.join(" ") : "";

    await query(
      `update website_sync_runs
          set status = 'succeeded', finished_at = now(), pages_discovered = $2, pages_indexed = $3,
              pages_updated = $4, pages_unchanged = $5, pages_failed = $6, pages_removed = $7, error = $8
        where id = $1`,
      [
        run.id,
        summary.discovered,
        summary.indexed,
        summary.updated,
        summary.unchanged,
        summary.failed,
        summary.removed,
        failuresFromNotes.slice(0, 1000),
      ]
    );

    await query(
      `update website_sync_settings
          set last_run_at = now(),
              last_success_at = now(),
              last_status = 'succeeded',
              last_error = $2,
              pages_discovered = $3,
              pages_indexed = $4,
              pages_updated = $5,
              pages_failed = $6,
              pages_removed = $7,
              next_sync_at = now() + ($8 || ' hours')::interval,
              locked_at = null,
              updated_at = now()
        where user_id = $1`,
      [
        userId,
        failuresFromNotes.slice(0, 1000),
        summary.discovered,
        summary.indexed,
        summary.updated,
        summary.failed,
        summary.removed,
        Number(settings.interval_hours || DEFAULT_INTERVAL_HOURS),
      ]
    );

    summary.conflicts = conflicts.length;
    summary.notes = crawl.notes;
    summary.sitemapUsed = crawl.sitemapUsed;
    summary.durationMs = crawl.durationMs;
    publish({ status: "succeeded", summary });
    return { run: { ...runApi({ ...run, status: "succeeded", finished_at: new Date().toISOString(), pages_discovered: summary.discovered, pages_indexed: summary.indexed, pages_updated: summary.updated, pages_unchanged: summary.unchanged, pages_failed: summary.failed, pages_removed: summary.removed }) }, summary, notes: crawl.notes };
  } catch (error) {
    runError = String(error.message || error).slice(0, 1000);
    summary.failed += 1;
    await query(
      `update website_sync_runs set status = 'failed', finished_at = now(), error = $2 where id = $1`,
      [run.id, runError]
    );
    await query(
      `update website_sync_settings
          set last_run_at = now(),
              last_status = 'failed',
              last_error = $2,
              locked_at = null,
              next_sync_at = now() + interval '1 hour',
              updated_at = now()
        where user_id = $1`,
      [userId, runError]
    );
    publish({ status: "failed", error: runError });
    error.runError = runError;
    throw error;
  } finally {
    running.delete(userId);
  }
}

export function isSyncRunning(userId) {
  return running.has(userId);
}

/* ---------- scheduling ---------- */

/* Claim accounts whose next run is due. The conditional update is what makes
   this safe when the process restarts mid-run or when Render briefly runs two
   instances: only the caller that changed the row runs the crawl. */
export async function claimDueAccounts(limit = 2) {
  const due = await query(
    `select user_id from website_sync_settings
      where enabled = true
        and website_url <> ''
        and coalesce(next_sync_at, now()) <= now()
        and (locked_at is null or locked_at < now() - interval '${STALE_LOCK_MINUTES} minutes')
      order by coalesce(next_sync_at, now()) asc
      limit ${Number(limit) || 1}`
  );

  const claimed = [];
  for (const row of due) {
    const updated = await one(
      `update website_sync_settings
          set locked_at = now(), last_status = 'running', updated_at = now()
        where user_id = $1
          and enabled = true
          and coalesce(next_sync_at, now()) <= now()
          and (locked_at is null or locked_at < now() - interval '${STALE_LOCK_MINUTES} minutes')
        returning user_id`,
      [row.user_id]
    );
    if (updated) claimed.push(updated.user_id);
  }
  return claimed;
}

let schedulerTimer = null;
let keepAwakeTimer = null;
let schedulerStartedAt = 0;

const KEEP_AWAKE_MS = 10 * 60 * 1000;

/* What the running process last did. /api/health reports it, so "the scheduler
   says it is on" can be checked against "the scheduler actually ticked". */
export const schedulerState = {
  started: false,
  startedAt: null,
  lastTickAt: null,
  lastTickDurationMs: 0,
  lastTickClaimed: 0,
  lastTickError: "",
  lastKeepAwakeAt: null,
  lastKeepAwakeOk: null,
};

/* A timer cannot fire in a process that the host has stopped. On a sleeping
   instance the due time passes with nobody awake, so the crawl waits for the
   next visitor — hours late, or a day later. A request to the service's own
   public address every ten minutes keeps the process alive and its schedule
   exact. It is skipped when the app has no public address (local tests). */
function startKeepAwake() {
  const base = String(env.appUrl || "").replace(/\/+$/, "");
  if (!base || env.appUrlIsLocal) return;
  const ping = async () => {
    try {
      const response = await fetch(`${base}/api/health`, {
        signal: AbortSignal.timeout(20000),
        headers: { "user-agent": "sbd-website-sync-keep-awake" },
      });
      schedulerState.lastKeepAwakeAt = new Date().toISOString();
      schedulerState.lastKeepAwakeOk = response.ok;
    } catch (error) {
      schedulerState.lastKeepAwakeAt = new Date().toISOString();
      schedulerState.lastKeepAwakeOk = false;
      console.error(`[website-sync] keep-awake request failed: ${error.message}`);
    }
  };
  keepAwakeTimer = setInterval(ping, KEEP_AWAKE_MS);
  keepAwakeTimer.unref?.();
  const first = setTimeout(ping, 60 * 1000);
  first.unref?.();
}

/* The live schedule, read from the database: which accounts are on, how many
   are due now and when the next one is due. Counts and times only, never a
   customer id or address. */
export async function schedulerSnapshot() {
  const counts = await one(
    `select count(*) filter (where enabled = true and website_url <> '')::int as enabled_accounts,
            count(*) filter (
              where enabled = true and website_url <> '' and coalesce(next_sync_at, now()) <= now()
            )::int as due_accounts,
            count(*) filter (where locked_at is not null and last_status = 'running')::int as locked_accounts,
            count(*) filter (where enabled = false and website_url <> '')::int as paused_accounts,
            min(next_sync_at) filter (where enabled = true and website_url <> '') as next_due_at
       from website_sync_settings`
  );
  const lastScheduledRun = await one(
    `select status, started_at, finished_at, error from website_sync_runs
      where trigger = 'schedule' order by started_at desc limit 1`
  );
  return {
    started: schedulerState.started,
    startedAt: schedulerState.startedAt,
    lastTickAt: schedulerState.lastTickAt,
    lastTickDurationMs: schedulerState.lastTickDurationMs,
    lastTickClaimed: schedulerState.lastTickClaimed,
    lastTickError: schedulerState.lastTickError,
    lastKeepAwakeAt: schedulerState.lastKeepAwakeAt,
    lastKeepAwakeOk: schedulerState.lastKeepAwakeOk,
    enabledAccounts: Number(counts?.enabled_accounts || 0),
    dueAccounts: Number(counts?.due_accounts || 0),
    lockedAccounts: Number(counts?.locked_accounts || 0),
    pausedAccounts: Number(counts?.paused_accounts || 0),
    nextDueAt: counts?.next_due_at || null,
    lastScheduledRun: lastScheduledRun
      ? {
          status: lastScheduledRun.status,
          startedAt: lastScheduledRun.started_at,
          finishedAt: lastScheduledRun.finished_at || null,
          error: String(lastScheduledRun.error || "").slice(0, 300),
        }
      : null,
  };
}

export function startWebsiteSyncScheduler() {
  if (!env.websiteSync.scheduler || schedulerTimer) return null;
  if (!env.websiteSync.autoStartUrl) {
    /* Nothing to seed, but due accounts may already exist (enabled earlier by
       an owner in the dashboard), so the ticking scheduler still runs. */
  }
  schedulerStartedAt = Date.now();
  schedulerState.started = true;
  schedulerState.startedAt = new Date(schedulerStartedAt).toISOString();
  const tick = async () => {
    const tickStarted = Date.now();
    schedulerState.lastTickAt = new Date(tickStarted).toISOString();
    try {
      const claimed = await claimDueAccounts(2);
      schedulerState.lastTickClaimed = claimed.length;
      schedulerState.lastTickError = "";
      if (claimed.length) {
        console.log(`[website-sync] scheduler tick ${schedulerState.lastTickAt} claimed ${claimed.length} due account(s)`);
      }
      for (const userId of claimed) {
        runWebsiteSync(userId, { trigger: "schedule", claimed: true }).catch((error) => {
          console.error(`[website-sync] scheduled run for ${userId} failed: ${error.message}`);
        });
      }
    } catch (error) {
      schedulerState.lastTickClaimed = 0;
      schedulerState.lastTickError = String(error.message || error).slice(0, 300);
      console.error(`[website-sync] scheduler check failed: ${error.message}`);
    } finally {
      schedulerState.lastTickDurationMs = Date.now() - tickStarted;
    }
  };
  schedulerTimer = setInterval(tick, 60 * 1000);
  schedulerTimer.unref?.();
  const first = setTimeout(tick, 10 * 1000);
  first.unref?.();
  /* TEMPORARY short-interval test: make every enabled schedule due in two
     minutes so a real automatic run can be observed on the live site. */
  void query(
    "update website_sync_settings set next_sync_at = now() + interval '2 minutes' where enabled = true and website_url <> ''"
  ).catch((error) => console.error(`[website-sync] temporary due-time test failed: ${error.message}`));

  startKeepAwake();
  console.log(
    "[website-sync] scheduler active — due websites are synced every minute, 24h interval per site" +
      (keepAwakeTimer ? "; the service is kept awake every 10 minutes so the schedule can fire" : "")
  );
  return schedulerTimer;
}

export function stopWebsiteSyncScheduler() {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
  if (keepAwakeTimer) clearInterval(keepAwakeTimer);
  keepAwakeTimer = null;
}

/* Website knowledge belongs to the customer account that represents the
   business, never to an operator account by default.

   Configuration is explicit: WEBSITE_SYNC_ACCOUNT_EMAIL names the one existing
   account that owns the platform's own website knowledge. The account is found
   by exact email and is never created, guessed or inferred from a role. If the
   variable is unset, nobody is configured automatically — each customer turns
   synchronisation on in its own dashboard.

   Accounts left configured by the earlier role-based seeding are paused here
   (settings disabled and their website knowledge deactivated, rows kept), so an
   operator account cannot silently hold or answer from website knowledge that
   belongs to the customer account. */
export async function retireOperatorWebsiteKnowledge(keepUserId = "") {
  const operators = await query(
    `select u.id from users u
      join website_sync_settings s on s.user_id = u.id
      where u.role = 'admin'
        and ($1::uuid is null or u.id <> $1::uuid)
        and (s.enabled = true or exists (
          select 1 from knowledge_items k
           where k.user_id = u.id and k.source = 'website' and k.disabled_at is null
        ))`,
    [keepUserId || null]
  );
  for (const operator of operators) {
    await query(
      "update website_sync_settings set enabled = false, last_status = 'paused', updated_at = now() where user_id = $1",
      [operator.id]
    );
    await query(
      `update knowledge_items set disabled_at = now(), updated_at = now()
        where user_id = $1 and source = 'website' and disabled_at is null`,
      [operator.id]
    );
    await query(
      "update website_pages set status = 'removed', updated_at = now() where user_id = $1 and status <> 'removed'",
      [operator.id]
    );
  }
  return operators.length;
}

export async function configureWebsiteSyncTarget() {
  const email = env.websiteSync.accountEmail;
  const target = email
    ? await one("select id, email, role from users where lower(email) = $1", [email])
    : null;

  if (email && !target) {
    console.warn(
      `[website-sync] WEBSITE_SYNC_ACCOUNT_EMAIL=${email} does not match any account — no website was configured and no account was created.`
    );
  }

  const retired = await retireOperatorWebsiteKnowledge(target?.id || "");
  if (retired) {
    console.log(
      `[website-sync] paused website knowledge on ${retired} operator account(s): the website belongs to the customer account.`
    );
  }

  if (!target) return [];

  const existing = await one("select * from website_sync_settings where user_id = $1", [target.id]);
  if (existing) {
    /* The owner's own dashboard choice always wins. Re-running the server must
       not overwrite a URL, a schedule or a paused state. */
    console.log(
      `[website-sync] ${email} already manages its own synchronisation (${existing.website_url || "no website"}); left unchanged.`
    );
    return [];
  }

  let url;
  try {
    url = validateUrlShape(env.websiteSync.autoStartUrl, {
      allowPrivate: env.websiteSync.allowPrivateHosts,
    });
  } catch (error) {
    console.warn(`[website-sync] no valid public website to queue for ${email}: ${error.message}`);
    return [];
  }

  await query(
    `insert into website_sync_settings (user_id, website_url, enabled, next_sync_at)
     values ($1, $2, true, now())
     on conflict (user_id) do nothing`,
    [target.id, url.href]
  );
  console.log(`[website-sync] queued ${url.href} for ${email}`);
  return [target.id];
}

/* Entry point for an external cron (Render Cron Job) or the built-in
   scheduler: run every account whose next sync is due, plus optionally one
   specific account. */
export async function syncDueAccounts({ limit = 3, userId = "" } = {}) {
  if (userId) {
    if (!(await accountHasPaidAccess(userId))) return [{ userId, skipped: true, reason: "SUBSCRIPTION_INACTIVE" }];
    return [await runWebsiteSync(userId, { trigger: "cron" })];
  }
  const claimed = await claimDueAccounts(limit);
  const results = [];
  for (const claim of claimed) {
    /* A lapsed account keeps its settings but the automatic crawl stops. The
       claim is consumed, so the scheduler does not retry it in a tight loop. */
    if (!(await accountHasPaidAccess(claim))) {
      results.push({ userId: claim, skipped: true, reason: "SUBSCRIPTION_INACTIVE" });
      continue;
    }
    results.push(await runWebsiteSync(claim, { trigger: "schedule", claimed: true }));
  }
  return results;
}

/* Retry a single failed page without re-crawling the whole site. The page is
   fetched with exactly the same guards as a full run: same host, public DNS,
   size and time limits, sanitised text extraction. */
export async function retryPage(userId, pageId) {
  const row = await one("select * from website_pages where id = $1 and user_id = $2", [pageId, userId]);
  if (!row) {
    const error = new Error("That page was not found.");
    error.status = 404;
    throw error;
  }
  const settings = await ensureSettings(userId);
  const root = validateUrlShape(settings?.website_url || row.url, {
    allowPrivate: env.websiteSync.allowPrivateHosts,
  });

  const response = await fetchText(row.url, {
    rootHost: root.hostname,
    allowPrivate: env.websiteSync.allowPrivateHosts,
    dnsCache: new Map(),
  });
  if (response.status >= 400) {
    const error = new Error(`The website answered ${response.status}.`);
    error.code = `HTTP_${response.status}`;
    throw error;
  }

  const page = extractPage(response.body, response.url);
  if (page.characters < 40) {
    const error = new Error(
      "No readable text was served for that page. If it is built by JavaScript only, publish server-readable HTML for it."
    );
    error.code = "NO_TEXT";
    throw error;
  }
  page.url = normaliseCrawlUrl(response.url, { base: root.href, rootHost: root.hostname }) || row.url;
  page.category = classifyPage(page.url, page.title);
  page.hash = contentHash(page.text, page.title);
  page.lastModified = response.lastModified;
  page.httpStatus = response.status;

  const unchanged = row.content_hash === page.hash && row.status !== "removed";
  const knowledgeItemId = unchanged
    ? row.knowledge_item_id
    : await upsertPageKnowledge(userId, page, row.knowledge_item_id);

  const updated = await one(
    `update website_pages
        set title = $3, path = $4, category = $5, description = $6, headings = $7, content = $8,
            content_hash = $9, characters = $10, http_status = $11, last_modified = $12,
            status = $13, error = '', knowledge_item_id = $14, site_origin = $15,
            last_crawled_at = now(), updated_at = now()
      where id = $1 and user_id = $2
      returning *`,
    [
      pageId,
      userId,
      page.title || page.url,
      new URL(page.url).pathname,
      page.category,
      page.description,
      page.headings.join("\n"),
      page.text,
      page.hash,
      page.characters,
      page.httpStatus,
      page.lastModified,
      unchanged ? "unchanged" : "indexed",
      knowledgeItemId,
      root.origin,
    ]
  );

  const failed = await one(
    "select count(*)::int as total from website_pages where user_id = $1 and status = 'failed'",
    [userId]
  );
  await query("update website_sync_settings set pages_failed = $2, updated_at = now() where user_id = $1", [
    userId,
    Number(failed?.total || 0),
  ]);

  return pageApi(updated);
}
