'use strict';
// When the live fetch of a review page fails (BRO-6762 hole 4), read the newest
// existing Wayback copy before giving up. Only an EXISTING 200 capture is used
// (the CDX index is read; no capture is ever requested), so it never triggers a
// crawl. The copy is read through the same injected fetchPage as the live attempt,
// so a failed live fetch costs one more fetchPage call through the scraper chain
// (web.archive.org is not a free-fetch host there) plus the CDX lookup. Bounded: it only runs after a live failure.

const { archiveSnapshotFetchUrl } = require('./archive-snapshot-url');
const { isNotFoundHtml } = require('./soft-404-body');

const MIN_HTML = 500;
const usable = (h) => typeof h === 'string' && h.length >= MIN_HTML;

/** Newest 200-status capture timestamp (14 digits) for a url, or null. */
async function latestCaptureTimestamp(url, opts = {}) {
  return captureTimestamp(url, 'latest', opts);
}

/**
 * Earliest 200-status capture (14 digits), or null: the copy most likely taken
 * before a paywall went up (gap-recovery ARCHIVE strategy, BRO-7171).
 * `unreachable` callers can tell "no capture" (null) from "CDX down" via
 * opts.onError.
 */
async function earliestCaptureTimestamp(url, opts = {}) {
  return captureTimestamp(url, 'earliest', opts);
}

/**
 * Up to `limit` distinct-content 200 captures, earliest first (CDX
 * collapse=digest drops byte-identical re-captures). No `to=` year bound: CDX
 * defaults to "up to now", and a hardcoded year silently stops seeing new
 * captures the January after it (BRO-7171 Stage 3). [] for none; a CDX failure
 * also returns [] and is reported through opts.onError so callers can tell
 * "archive empty" from "archive unavailable".
 * @returns {Promise<string[]>} 14-digit timestamps
 */
// BRO-8740: a healthy CDX answer took 13-44s on 2026-12-04 (archive.org cuts
// a query at 60s itself); 15s timed most of them out, read as no capture.
const CDX_TIMEOUT_MS = 60000;

async function listCaptureTimestamps(url, { limit = 5, fetchJson, onError, priority } = {}) {
  const get = fetchJson || ((u) => defaultFetchJson(u, { priority }));
  const n = Math.max(1, Math.min(50, parseInt(limit, 10) || 5));
  const cdx = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(url)}&output=json&fl=timestamp&filter=statuscode:200&collapse=digest&limit=${n}`;
  try {
    const rows = await get(cdx);
    if (!Array.isArray(rows)) return [];
    return rows.slice(1).map((r) => String(Array.isArray(r) ? r[0] : r)).filter((t) => /^\d{14}$/.test(t));
  } catch (e) {
    if (onError) onError(e);
    return [];
  }
}

// BRO-8898: every web.archive.org request here goes through the shared limiter (pace + shared backoff across all
// processes). These plain fetch() calls bypassed it, so the 16-shard sweep's capture listings ran unpaced on top of the
// paced exact lookups and kept web.archive.org refusing this Mac. The timeout starts at admission, not in the queue;
// a queue wait past ARCHIVE_QUEUE_MAX_MS throws a typed rate_limited error (non-evidence for every caller).
const ARCHIVE_QUEUE_MAX_MS = 90000;
// BRO-9097: a request the limiter refuses (queue too long, shared backoff, 429/503) is asked once through the capped
// proxy lane when it is an exact index lookup or a snapshot read (the same lane gap-url-find.js uses for exact lookups).
// Any proxy miss rethrows the ORIGINAL rate_limited error, so the caller's non-evidence meaning is unchanged.
const WAYBACK_ERROR_PAGE_RE = /<title>\s*Wayback Machine\s*<\/title>/i;
// BRO-9244: priority 'urgent' (the nightly ARCHIVE strategy only) goes ahead of the shared Wayback queue: the concurrent
// URL_FIND pool kept that queue 180-290s deep, past ARCHIVE_QUEUE_MAX_MS, so 130/130 ARCHIVE reads on the Dec 16-17
// nightlies were refused (the proxy rescue below is dead: ScrapingBee is off for good, BRO-9399). Others keep 'high'.
async function archiveFetch(u, { timeoutMs = CDX_TIMEOUT_MS, headers, fetchViaProxy = null, priority = 'high' } = {}) {
  const RL = require('./archive-rate-limiter');
  try {
    return await RL.rateLimitedFetch(u, headers ? { headers } : {}, { maxWaitMs: ARCHIVE_QUEUE_MAX_MS, timeoutMs, priority });
  } catch (e) {
    if (!e || !e.rateLimited) throw e;
    const index = RL.proxyLaneApplies(u, { priority: 'high' });
    const snap = !index && RL.snapshotProxyApplies(u);
    if (!index && !snap) throw e;
    if (!fetchViaProxy && process.env.NODE_TEST_CONTEXT) throw e; // a unit test never pays a live proxy call
    let body;
    try {
      body = await RL.proxyIndexFetch(u, e, { host: snap ? RL.WAYBACK_SNAPSHOT_LANE : RL.WAYBACK, timeoutMs: Math.min(timeoutMs, 45000), fetchViaProxy: fetchViaProxy || ((x, o) => require('./scraper').fetchWithScrapingBee(x, o)) });
    } catch (pe) {
      if (pe && pe.authRequired) throw pe; // BRO-9244: IA's auth refusal is the answer
      if (pe && pe.indexRefused) return new Response('', { status: 403 }); // BRO-9328: same answer as a direct bare 403
      e.proxyTried = true; throw e;
    }
    // Ship-check: an empty relayed body is not IA's empty answer (output=json answers "[]"), and a short body or the
    // Wayback chrome on an id_/raw read is IA's error page: both stay the original non-evidence error, never "no capture".
    if (!String(body).trim() || (snap && (String(body).length < 500 || WAYBACK_ERROR_PAGE_RE.test(String(body).slice(0, 4000))))) { e.proxyTried = true; throw e; }
    // An index answer relayed by the proxy can be IA's 200 "upstream_error" auth envelope: a blocked route, never rows.
    // (Snapshot bodies are never classified: a review quoting the phrase would read as blocked.)
    if (index) { const AC = require('./archive-cdx'); if (AC.classifyArchiveResponse(200, body)) throw AC.authRequiredError(u); }
    return new Response(body, { status: 200 });
  }
}

async function defaultFetchJson(u, { priority } = {}) {
  {
    const r = await archiveFetch(u, priority ? { priority } : {});
    if (!r.ok) {
      // BRO-8000: IA refuses CDX without auth; that is a blocked route, not "no capture".
      const AC = require('./archive-cdx');
      const body = await r.text().catch(() => '');
      if (AC.classifyArchiveResponse(r.status, body)) throw AC.authRequiredError(u);
      throw new Error(`CDX HTTP ${r.status}`);
    }
    // BRO-8740 ship-check: CDX answers "no captures" with an empty body (archive-cdx.js); that is an answer, not an outage.
    const txt = await r.text();
    return txt.trim() ? JSON.parse(txt) : [];
  }
}

async function captureTimestamp(url, which, { fetchJson, onError } = {}) {
  const get = fetchJson || (async (u) => {
    {
      const r = await archiveFetch(u);
      if (!r.ok) {
        const AC = require('./archive-cdx');
        const body = await r.text().catch(() => '');
        if (AC.classifyArchiveResponse(r.status, body)) throw AC.authRequiredError(u);
        throw new Error(`CDX HTTP ${r.status}`);
      }
      const txt = await r.text();
      if (require('./archive-cdx').classifyArchiveResponse(r.status, txt)) throw require('./archive-cdx').authRequiredError(u);
      return txt.trim() ? JSON.parse(txt) : [];
    }
  });
  const limit = which === 'earliest' ? '1' : '-1';
  const cdx = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(url)}&output=json&fl=timestamp&filter=statuscode:200&limit=${limit}`;
  try {
    const rows = await get(cdx);
    if (!Array.isArray(rows) || rows.length < 2) return null;
    const pick = which === 'earliest' ? rows[1] : rows[rows.length - 1];
    const ts = Array.isArray(pick) ? pick[0] : pick;
    return /^\d{14}$/.test(String(ts)) ? String(ts) : null;
  } catch (e) {
    if (onError) onError(e);
    return null;
  }
}

/**
 * @param {string} url
 * @param {object} o
 * @param {(u:string)=>Promise<any>} o.fetchPageFn  - same shape the live fetch uses
 * @param {Function} [o.fetchJson]                  - CDX lookup (injectable)
 * @returns {Promise<{html:string|null, via:'live'|'archive'|null, snapshot?:string, error?:string}>}
 */
async function fetchWithArchiveFallback(url, { fetchPageFn, fetchJson } = {}) {
  let liveError = null;
  try {
    const r = await fetchPageFn(url);
    const html = (r && (r.content || r.html || r.body)) || (typeof r === 'string' ? r : null);
    // BRO-7147: a 200 "Page not found" template from an unlocker is a failed fetch.
    if (usable(html) && !isNotFoundHtml(html)) return { html, via: 'live' };
    liveError = usable(html) ? 'live page is the site\'s not-found template' : `no usable HTML (${html ? html.length : 0} chars)`;
  } catch (e) { liveError = `fetch failed: ${e.message}`; }
  let cdxBlocked = false; let cdxError = null;
  const ts = await latestCaptureTimestamp(url, { fetchJson, onError: (e) => { if (e && e.kind === 'archive_auth_required') cdxBlocked = true; else cdxError = e; } });
  const snapUrl = ts ? archiveSnapshotFetchUrl(url, ts) : null;
  // BRO-8000: a blocked CDX is not "no capture". BRO-8740: nor is a 503/504/timeout.
  if (!snapUrl) return { html: null, via: null, error: `${liveError}; ${cdxBlocked ? 'archive_auth_required (archive.org CDX blocked for this host, capture unknown)' : cdxError ? `archive.org index unavailable (${String(cdxError.message || cdxError).slice(0, 60)}), capture unknown` : 'no archive.org capture'}` };
  try {
    const r = await fetchPageFn(snapUrl);
    const html = (r && (r.content || r.html || r.body)) || (typeof r === 'string' ? r : null);
    if (usable(html) && !isNotFoundHtml(html)) return { html, via: 'archive', snapshot: ts };
    return { html: null, via: null, error: `${liveError}; archive copy unusable` };
  } catch (e) {
    return { html: null, via: null, error: `${liveError}; archive fetch failed: ${e.message}` };
  }
}

/**
 * What to do with extracted text when the page came from archive.org.
 * 'ok' = proceed; 'stub' = live fetch failed and the copy is thin, queue a retry stub;
 * 'refuse' = thin copy and no stub requested (BRO-5874 refusal).
 */
function archiveCopyDisposition({ viaArchive, explicitSnapshot, stubOnFailure, textLength }) {
  if (!viaArchive && !explicitSnapshot) return 'ok';
  if ((textLength || 0) >= 1000) return 'ok';
  if (viaArchive && !explicitSnapshot && stubOnFailure) return 'stub';
  return 'refuse';
}

module.exports = {
  CDX_TIMEOUT_MS, ARCHIVE_QUEUE_MAX_MS, archiveFetch,
  archiveCopyDisposition, fetchWithArchiveFallback, latestCaptureTimestamp, earliestCaptureTimestamp, listCaptureTimestamps };
