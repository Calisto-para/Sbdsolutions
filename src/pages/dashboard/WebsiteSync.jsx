import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";

const STATUS_LABEL = {
  indexed: "Indexed",
  updated: "Updated",
  unchanged: "Unchanged",
  failed: "Failed",
  removed: "Removed",
  pending: "Pending",
};

const RUN_STATUS_LABEL = {
  succeeded: "Succeeded",
  failed: "Failed",
  running: "Running",
  pending: "Not run yet",
};

const CATEGORY_LABEL = {
  home: "Homepage",
  about: "About",
  services: "Services",
  products: "Products",
  pricing: "Pricing",
  contact: "Contact",
  faq: "FAQ",
  policy: "Policies",
  documentation: "Documentation",
  projects: "Projects",
  other: "Other",
};

const when = (value) => (value ? new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "—");

/* Automatic website knowledge synchronisation.

   The administrator sets the public website, turns synchronisation on and can
   start a run at any time. The server crawls the site in the background, so
   this screen polls while a run is in progress instead of holding one request
   open until the crawl finishes. */
export default function WebsiteSync({ setError, setNotice }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState({ websiteUrl: "", enabled: true, intervalHours: 24 });
  const [busy, setBusy] = useState("");
  const [localError, setLocalError] = useState("");
  const [openPage, setOpenPage] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const payload = await api("/knowledge/website");
      if (!mounted.current) return;
      setData(payload);
      const settings = payload.settings || {};
      setForm((current) => ({
        websiteUrl: current.websiteUrl || settings.websiteUrl || payload.suggestedUrl || "",
        enabled: current.websiteUrl ? current.enabled : settings.enabled !== false,
        intervalHours: settings.intervalHours || current.intervalHours || 24,
      }));
    } catch (err) {
      if (mounted.current) setLocalError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const status = data?.settings?.status || "";
  const running = Boolean(data?.settings?.running) || status === "running";
  useEffect(() => {
    if (running) {
      const timer = setInterval(load, 3000);
      return () => clearInterval(timer);
    }
    /* A scheduled run can start and finish while this page is open — in a few
       seconds. Without this, the timestamps stay at the values the page loaded
       with and an automatic run looks like it never happened. */
    if (!(data?.settings?.enabled && data?.settings?.websiteUrl)) return undefined;
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, [running, load, data?.settings?.enabled, data?.settings?.websiteUrl]);

  const clearMessages = () => {
    setLocalError("");
    setError("");
    setNotice("");
  };

  async function save(event) {
    event.preventDefault();
    clearMessages();
    setBusy("save");
    try {
      const payload = await api("/knowledge/website", { method: "PUT", body: form });
      setNotice(payload.message);
      await load();
    } catch (err) {
      setLocalError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function syncNow() {
    clearMessages();
    setBusy("sync");
    try {
      const payload = await api("/knowledge/website/sync", { method: "POST" });
      setNotice(payload.message);
      await load();
    } catch (err) {
      setLocalError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function retry(page) {
    clearMessages();
    setBusy(page.id);
    try {
      const payload = await api(`/knowledge/website/pages/${page.id}/retry`, { method: "POST" });
      setNotice(payload.message);
      await load();
    } catch (err) {
      setLocalError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function resolve(conflict) {
    clearMessages();
    try {
      await api(`/knowledge/website/conflicts/${conflict.id}/resolve`, { method: "POST" });
      setNotice("Marked as reviewed.");
      await load();
    } catch (err) {
      setLocalError(err.message);
    }
  }

  if (!data) {
    return localError ? (
      <div className="form-alert form-alert--error">{localError}</div>
    ) : (
      <div className="dash-loading">Loading website synchronisation…</div>
    );
  }

  const settings = data.settings || {};
  const stats = data.stats || {};
  const runs = data.runs || [];
  const pages = data.pages || [];
  const conflicts = data.conflicts || [];
  const lastRun = runs[0];

  return (
    <div className="dash-stack">
      {localError ? <div className="form-alert form-alert--error">{localError}</div> : null}

      <section className="panel panel--form">
        <div className="panel-head">
          <h3>Automatic website knowledge</h3>
          <p>
            Your assistant learns from your public website automatically. Every 24 hours the site is read
            again; pages that changed are re-indexed, new pages are added and pages that disappeared are
            switched off. Anything you typed or uploaded yourself is never changed.
          </p>
        </div>

        <form className="dash-form" onSubmit={save}>
          <div className="form-grid">
            <div className="field field--full">
              <label htmlFor="syncUrl">Website address</label>
              <input
                id="syncUrl"
                type="url"
                value={form.websiteUrl}
                onChange={(event) => setForm({ ...form, websiteUrl: event.target.value })}
                placeholder="https://yourbusiness.com"
                maxLength={300}
                required
              />
              <span className="field-hint">
                Only this website is crawled. Private pages, sign-in areas, dashboards and checkout pages are
                never read.
              </span>
            </div>
            <div className="field">
              <label htmlFor="syncInterval">Synchronise every</label>
              <select
                id="syncInterval"
                value={String(form.intervalHours)}
                onChange={(event) => setForm({ ...form, intervalHours: Number(event.target.value) })}
              >
                <option value="6">6 hours</option>
                <option value="12">12 hours</option>
                <option value="24">24 hours</option>
                <option value="48">2 days</option>
                <option value="168">7 days</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="syncEnabled">Synchronisation</label>
              <label className="sync-toggle" htmlFor="syncEnabled">
                <input
                  id="syncEnabled"
                  type="checkbox"
                  checked={form.enabled}
                  onChange={(event) => setForm({ ...form, enabled: event.target.checked })}
                />
                <span>{form.enabled ? "On — runs automatically" : "Paused — existing knowledge kept"}</span>
              </label>
            </div>
          </div>

          <div className="dash-actions">
            <button className="btn btn--primary" type="submit" disabled={Boolean(busy)}>
              {busy === "save" ? "Saving…" : "Save synchronisation"}
            </button>
            <button
              className="btn btn--ghost"
              type="button"
              onClick={syncNow}
              disabled={Boolean(busy) || running || !settings.websiteUrl}
            >
              {running ? "Reading the website…" : busy === "sync" ? "Starting…" : "Sync now"}
            </button>
          </div>
        </form>
      </section>

      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h3>Synchronisation status</h3>
            <p>What was read, when it ran, and what needs attention.</p>
          </div>
          <span className={`sync-pill is-${running ? "running" : settings.status || "pending"}`}>
            {running ? "Running now" : RUN_STATUS_LABEL[settings.status] || "Not run yet"}
          </span>
        </div>

        <div className="sync-status">
          <div>
            <span>Last successful sync</span>
            <strong>{when(settings.lastSuccessAt)}</strong>
          </div>
          <div>
            <span>Next scheduled sync</span>
            <strong>{settings.enabled && settings.websiteUrl ? when(settings.nextSyncAt) : "Paused"}</strong>
          </div>
          <div>
            <span>Pages discovered</span>
            <strong>{settings.totals?.discovered ?? stats.discovered ?? 0}</strong>
          </div>
          <div>
            <span>Pages indexed</span>
            <strong>{stats.indexed ?? 0}</strong>
          </div>
          <div>
            <span>Updated last run</span>
            <strong>{lastRun?.updated ?? 0}</strong>
          </div>
          <div>
            <span>Failed pages</span>
            <strong className={stats.failed ? "is-warning" : ""}>{stats.failed ?? 0}</strong>
          </div>
        </div>

        {settings.error ? (
          <p className="form-alert form-alert--error sync-note">{settings.error}</p>
        ) : null}

        {conflicts.length ? (
          <div className="sync-conflicts">
            <h4>Needs your decision ({conflicts.length})</h4>
            <p className="panel-note">
              The website and your saved information disagree. Nothing was changed automatically — confirm
              which is correct, then update the other place.
            </p>
            <ul>
              {conflicts.map((conflict) => (
                <li key={conflict.id} className="sync-conflict">
                  <p>{conflict.message}</p>
                  <button className="panel-link" type="button" onClick={() => resolve(conflict)}>
                    Mark as reviewed
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>Discovered pages ({pages.length})</h3>
          <p>
            Every page the crawler found, with its indexing status. A failed page keeps the previous version
            of its knowledge and can be retried on its own.
          </p>
        </div>

        {pages.length ? (
          <ul className="sync-pages">
            {pages.map((page) => (
              <li key={page.id} className={`sync-page is-${page.status}`}>
                <div className="sync-page-head">
                  <span className={`badge badge--${page.status}`}>{STATUS_LABEL[page.status] || page.status}</span>
                  <span className="badge badge--category">{CATEGORY_LABEL[page.category] || "Other"}</span>
                  <strong>{page.title}</strong>
                </div>
                <p className="sync-page-url">
                  {page.path} · {page.characters.toLocaleString("en-GB")} characters ·{" "}
                  {page.lastCrawledAt ? `read ${when(page.lastCrawledAt)}` : "not read yet"}
                </p>
                {page.error ? <p className="sync-page-error">{page.error}</p> : null}
                <div className="training-actions">
                  {page.preview ? (
                    <button
                      className="panel-link"
                      type="button"
                      onClick={() => setOpenPage(openPage === page.id ? "" : page.id)}
                    >
                      {openPage === page.id ? "Hide extracted text" : "View extracted text"}
                    </button>
                  ) : null}
                  {page.status === "failed" ? (
                    <button
                      className="panel-link"
                      type="button"
                      onClick={() => retry(page)}
                      disabled={busy === page.id}
                    >
                      {busy === page.id ? "Retrying…" : "Retry page"}
                    </button>
                  ) : null}
                </div>
                {openPage === page.id && page.preview ? (
                  <pre className="kb-document-text">{page.preview}</pre>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <div className="empty">
            No pages have been read yet. Save your website address and choose Sync now.
          </div>
        )}
      </section>

      {runs.length ? (
        <section className="panel">
          <div className="panel-head">
            <h3>Recent synchronisations</h3>
            <p>The last {runs.length} runs, with what changed each time.</p>
          </div>
          <ul className="sync-runs">
            {runs.map((run) => (
              <li key={run.id}>
                <span className={`sync-pill is-${run.status}`}>{RUN_STATUS_LABEL[run.status] || run.status}</span>
                <span className="sync-run-meta">
                  {when(run.startedAt)} · {run.trigger} · {run.indexed} new · {run.updated} updated ·{" "}
                  {run.unchanged} unchanged · {run.failed} failed{run.removed ? ` · ${run.removed} removed` : ""}
                </span>
                {run.error ? <span className="sync-page-error">{run.error}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
