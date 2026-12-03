'use strict';
/**
 * serp-opaque-resolve.js — BRO-8721: turn Google's opaque click tokens back
 * into result URLs.
 *
 * Scrapingdog (`google.com/url?opi=..&url=CAES..&sa=U&usg=..`) and Bright Data
 * (relative `/goto?url=CAES..`) both hand back tokens instead of links for most
 * results past rank ~2. url-discovery dropped them (BRO-7171 Stage 2b): 3,136 of
 * 4,365 organic results (72%) in the 2026-12-03 URL_FIND batch.
 *
 * Probe 2026-12-03: a plain GET on either token (redirect: manual) answers
 * 302 with the article in `Location`. Back-to-back GETs (~4 in a second) get a
 * 200 JavaScript interstitial for a few minutes instead (what the 2026-11-09
 * probe saw) and every token answers that way for ~3 minutes; one GET per
 * 2-8s resolved 19/19. So: resolve only results that look like they answer the
 * query, a few per search, one GET per 3s, and pause on the first interstitial.
 * No paid route exists: Scrapingdog refuses google.com URLs and Bright Data
 * answers "this endpoint is not supported" for /url and /goto in API and proxy
 * mode alike (probed 2026-12-03).
 *
 * Opt-in per call (url-discovery chainOpts.resolveOpaque, set by URL_FIND only):
 * press-night flows must never wait on pacing.
 *
 * When the redirect is throttled, one relevant unresolved result per search is
 * re-searched by its exact title on its own site (titleRequeryFor; one paid
 * Scrapingdog call, SERP_OPAQUE_REQUERY_MAX per process, default 300).
 *
 * Env: SERP_OPAQUE_RESOLVE=0 kill switch (both paths); SERP_OPAQUE_RESOLVE_MAX per-process cap (default 1500).
 */

const { isOpaqueGoogleRedirect, isUnresolvableRedirectUrl } = require('./unresolvable-url');

const PER_SEARCH_MAX = 3;
const GAP_MS = 3000;
// A slot further out than this is skipped, not queued: concurrent URL_FIND
// searches must not stall behind each other (second-opinion review).
const MAX_WAIT_MS = 10000;
// The throttle is per IP and lifts in ~3 minutes (probe 2026-12-03), so any
// miss pauses resolution: 3 min, doubling per consecutive miss, at most 20.
const BREAKER_BASE_MS = 3 * 60 * 1000;
const BREAKER_MAX_MS = 20 * 60 * 1000;
const TIMEOUT_MS = 8000;

const state = { nextSlotMs: 0, strikes: 0, openUntil: 0, used: 0, memo: new Map() };
function resetOpaqueResolveState() {
  state.nextSlotMs = 0; state.strikes = 0; state.openUntil = 0; state.used = 0; state.memo.clear();
  requeryState.used = 0;
}

/** An unreadable google /url or /goto token (no http target inside). Pure. */
function isOpaqueToken(url) {
  return isOpaqueGoogleRedirect(url);
}

function fold(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[“”«»„"]/g, '"').replace(/[‘’`]/g, "'").toLowerCase();
}
const STOP = new Set(['the', 'and', 'for', 'review', 'reviews', 'broadway', 'west', 'end', 'off', 'theatre', 'theater', 'musical', 'play', 'with', 'from']);

/**
 * The words a result must show to be worth a resolve: the query's quoted
 * phrases (any one suffices), else its plain terms (two needed). Pure.
 */
function queryTerms(query) {
  const q = fold(query).replace(/\b(?:site|after|before|inurl|intitle):\S+/g, ' ').replace(/[()]/g, ' ');
  const phrases = [...q.matchAll(/"([^"]{2,})"/g)].map((m) => m[1].replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const words = q.replace(/"[^"]*"/g, ' ').split(/[^a-z0-9']+/)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && w !== 'or' && !STOP.has(w));
  return { phrases, words };
}

// Breadcrumbs of index pages: never a review.
const INDEX_CRUMB = /›\s*(?:tag|tags|topic|topics|category|categories|author|authors|contributors?|people|search)\b/i;

/** Should this opaque result be resolved for this query? Pure. */
function worthResolving(result, query) {
  if (!result) return false;
  if (INDEX_CRUMB.test(String(result.displayed_link || result.displayedLink || ''))) return false;
  const hay = fold(`${result.title || ''} ${result.snippet || result.description || ''} ${result.displayed_link || ''}`)
    .replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ');
  const { phrases, words } = queryTerms(query);
  if (phrases.length) return phrases.some((p) => hay.includes(p));
  if (!words.length) return false;
  return words.filter((w) => new RegExp(`(^| )${w}( |$)`).test(hay)).length >= Math.min(2, words.length);
}

function enabled(env = process.env) {
  return String(env.SERP_OPAQUE_RESOLVE || '1').trim() !== '0';
}
function processCap(env = process.env) {
  const n = parseInt(env.SERP_OPAQUE_RESOLVE_MAX || '1500', 10);
  return Number.isFinite(n) && n >= 0 ? n : 1500;
}

/** The absolute URL to GET for a token (Bright Data's are relative). Pure. */
function tokenFetchUrl(token) {
  return String(token).startsWith('/') ? `https://www.google.com${token}` : String(token);
}

/** A redirect target we accept: http(s), not google, not another token. Pure. */
function acceptableTarget(loc) {
  if (!loc || isUnresolvableRedirectUrl(loc)) return false;
  try { return !/(^|\.)google\.[a-z.]+$/i.test(new URL(loc).hostname); } catch { return false; }
}

/**
 * Resolve one token: GET it without following the redirect, read Location.
 * @returns {Promise<{url:string|null, why:string}>}
 */
async function resolveToken(token, { fetchImpl = globalThis.fetch, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), env = process.env } = {}) {
  if (state.memo.has(token)) return { url: state.memo.get(token), why: 'memo' };
  if (!enabled(env)) return { url: null, why: 'disabled' };
  if (state.used >= processCap(env)) return { url: null, why: 'cap' };
  const t = now();
  if (state.openUntil > t) return { url: null, why: 'breaker' };
  // Reserve the slot synchronously (before any await) so parallel searches queue at the gap.
  const slot = Math.max(t, state.nextSlotMs);
  if (slot - t > MAX_WAIT_MS) return { url: null, why: 'busy' };
  state.nextSlotMs = slot + GAP_MS;
  state.used++;
  if (slot > t) await sleep(slot - t);
  let res;
  try {
    res = await fetchImpl(tokenFetchUrl(token), { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    strike(now());
    return { url: null, why: 'error' };
  }
  const loc = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
  if (res && res.status >= 300 && res.status < 400 && acceptableTarget(loc)) {
    state.strikes = 0;
    state.memo.set(token, loc);
    return { url: loc, why: 'resolved' };
  }
  // 200 = the JavaScript interstitial (throttled); anything else is a miss too.
  strike(now());
  return { url: null, why: res && res.status === 200 ? 'interstitial' : `status_${res && res.status}` };
}

function strike(t) {
  state.strikes++;
  state.openUntil = t + Math.min(BREAKER_BASE_MS * 2 ** (state.strikes - 1), BREAKER_MAX_MS);
}

/**
 * Replace opaque-token results with their real URLs where worth it. Order is
 * kept; a token left unresolved stays in place (the caller drops it as before).
 * @param {Array<{url:string,title?:string,snippet?:string,displayed_link?:string}>} results
 * @returns {Promise<{results:Array, resolved:number, unresolvedWorth:number, misses:Object<string,number>}>}
 *   unresolvedWorth: tokens that looked relevant but were not resolved (breaker,
 *   cap, busy, failure): the answer is incomplete and must not be cached.
 */
async function resolveOpaqueResults(results, query, deps = {}) {
  if (!Array.isArray(results)) return { results, resolved: 0, unresolvedWorth: 0, misses: {} };
  const out = results.slice();
  let resolved = 0; let unresolvedWorth = 0; let tries = 0; const misses = {};
  for (let i = 0; i < out.length; i++) {
    const r = out[i];
    if (!r || !isOpaqueToken(r.url) || !worthResolving(r, query)) continue;
    // The per-search limit is a fixed policy, not a failure: it does not block caching.
    if (tries >= PER_SEARCH_MAX) continue;
    tries++;
    const got = await resolveToken(r.url, deps);
    if (got.url) { out[i] = { ...r, url: got.url, tokenResolved: true }; resolved++; } else { unresolvedWorth++; misses[got.why] = (misses[got.why] || 0) + 1; }
  }
  return { results: out, resolved, unresolvedWorth, misses };
}

/**
 * Fallback when the redirect is throttled: search the opaque result's own title
 * on its own site, which usually returns the same article with a real link.
 * Returns null when the row has no usable title or host. Pure.
 * @returns {{query:string, host:string, titleKey:string}|null}
 */
function titleRequeryFor(row) {
  if (!row) return null;
  const m = String(row.displayed_link || row.displayedLink || '').match(/^(?:https?:\/\/)?([a-z0-9.-]+\.[a-z]{2,})/i);
  if (!m) return null;
  const host = m[1].toLowerCase().replace(/^www\./, '');
  if (/(^|\.)google\./.test(host)) return null;
  // Drop a truncation ellipsis and a trailing " - Outlet" / " | Outlet" suffix.
  let title = String(row.title || '').replace(/\s*(?:\.\.\.|…)\s*$/, '').trim();
  title = title.replace(/\s+[|–—-]\s+[^|–—-]{2,40}$/, '').trim();
  const titleKey = titleKeyOf(title);
  if (titleKey.split(' ').length < 3) return null; // too generic to be a precise match
  return { query: `site:${host} "${title.replace(/"/g, '')}"`, host, titleKey };
}

function titleKeyOf(s) {
  return fold(s).replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Pick the re-query result that is the same article: same site, title starts with the key. Pure. */
function pickRequeryMatch(plan, results) {
  if (!plan || !Array.isArray(results)) return null;
  for (const r of results) {
    if (!r || !r.url || isOpaqueToken(r.url) || !acceptableTarget(r.url)) continue;
    let h;
    try { h = new URL(r.url).hostname.toLowerCase().replace(/^www\./, ''); } catch { continue; }
    if (h !== plan.host && !h.endsWith(`.${plan.host}`)) continue;
    if (titleKeyOf(r.title).startsWith(plan.titleKey)) return r.url;
  }
  return null;
}

function requeryCap(env = process.env) {
  const n = parseInt(env.SERP_OPAQUE_REQUERY_MAX || '300', 10);
  return Number.isFinite(n) && n >= 0 ? n : 300;
}
const requeryState = { used: 0 };
/** Claim one title re-query from the per-process budget. */
function takeRequery(env = process.env) {
  if (!enabled(env) || requeryState.used >= requeryCap(env)) return false;
  requeryState.used++;
  return true;
}

module.exports = {
  titleRequeryFor, pickRequeryMatch, takeRequery,
  resolveOpaqueResults, resolveToken, worthResolving, queryTerms, isOpaqueToken, tokenFetchUrl, acceptableTarget,
  resetOpaqueResolveState, PER_SEARCH_MAX, GAP_MS, MAX_WAIT_MS, BREAKER_BASE_MS, BREAKER_MAX_MS,
};
