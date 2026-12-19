/**
 * url-find-failure-class.js: why a URL_FIND method failed (BRO-8810).
 *
 * For days the reports said the Internet Archive and Common Crawl were "down".
 * Neither was: Wayback prefix CDX needs auth (403) and Common Crawl refuses this
 * Mac's IP at connect (200 via ScrapingBee). "Down" may only be said after a
 * second IP also fails. Classes:
 *   down          fails from a second IP (the proxy chain) too
 *   blocked_us    refused here (connect refused / 403 / reset), answers from a second IP
 *   auth_required needs login / authorization (403 "requires authorization", missing key)
 *   rate_limited  429 from the source
 *   transient     random load-shedding (5xx / timeout) that the second IP did answer
 *
 * No requires on purpose (the morning digest / nightly row load this through
 * url-find-method-health.js, which must stay light). Network is injected.
 */
'use strict';
const AC = require('./archive-cdx'); // the one place that knows Wayback CDX URLs (archive-cdx.test.mjs class guard)

const CLASSES = Object.freeze(['down', 'blocked_us', 'auth_required', 'rate_limited', 'transient']);
// Owner-facing wording: "down" is only for a confirmed outage.
const CLASS_LABEL = Object.freeze({
  down: 'down',
  blocked_us: 'blocking us',
  auth_required: 'needs login',
  rate_limited: 'rate limiting us',
  transient: 'slow or flaky',
});
const labelFor = (cls) => CLASS_LABEL[cls] || String(cls || 'failing');

// Every URL_FIND method key (gap-url-find METHODS) and how its failures are classified.
// The test asserts this table covers METHODS exactly, so a seventh method cannot ship unclassified.
const METHOD_FAILURE_RULES = Object.freeze({
  AGG_LINK: 'local-files',       // reads archived aggregator pages from disk: no network, nothing to classify
  OUTLET_SITEMAP: 'network',     // fetches the outlet's sitemap directly: classified + confirmed via proxy
  WAYBACK_CDX: 'network',        // index; breaker + confirmation probe
  COMMON_CRAWL: 'network',       // index; breaker + confirmation probe
  SERP: 'provider',              // already goes through the paid proxy chain: its own failure IS the second-IP answer
  SLUG_GUESS: 'local-guess',     // builds guessed URLs, fetches nothing itself (candidates are verified by the caller)
});

const CONNECT_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);
const AUTH_BODY_RE = /requires authori[sz]ation|authorization required|login required|sign in to continue|status_code=401/i;

function errCode(e) { return (e && (e.code || (e.cause && e.cause.code))) || ''; }

/**
 * What the failure looks like from THIS machine alone. Pure.
 * Returns {cls, needsConfirm}: cls is final unless needsConfirm (then a second-IP probe decides
 * between blocked_us / transient and down).
 */
function classifyLocal(e) {
  if (!e) return { cls: 'transient', needsConfirm: true };
  const msg = String(e.message || '');
  if (e.kind === 'archive_auth_required' || e.code === 'archive_auth_required' || /^archive_auth_required\b/.test(msg)) return { cls: 'auth_required', needsConfirm: false };
  if (e.kind === 'index_ip_blocked' || /^index_ip_blocked\b/.test(msg)) return { cls: 'blocked_us', needsConfirm: false };
  // BRO-8826: a connect refusal / reset / 503 from an archive host under our own load, or the shared limiter pausing us: pacing, never down / blocked_us.
  if (e.kind === 'rate_limited' || e.rateLimited || /^rate_limited\b/.test(msg)) return { cls: 'rate_limited', needsConfirm: false };
  if (e.kind === 'no_key' || /^no_serp_key\b/.test(msg)) return { cls: 'auth_required', needsConfirm: false };
  // BRO-8808: the request already went through the proxy chain and failed there: not our IP. The probe decides transient vs down.
  if (e.viaProxy) return { cls: 'transient', needsConfirm: true };
  const status = Number(e.status) || (/^HTTP (\d{3})\b/.exec(msg) || [])[1] * 1 || 0;
  if (status === 401 || status === 407) return { cls: 'auth_required', needsConfirm: false };
  if (status === 429) return { cls: 'rate_limited', needsConfirm: false };
  if (status === 403) return { cls: AUTH_BODY_RE.test(`${msg} ${e.body || ''}`) ? 'auth_required' : 'blocked_us', needsConfirm: !AUTH_BODY_RE.test(`${msg} ${e.body || ''}`) };
  if (status >= 400 && status < 500 && status !== 408) return { cls: null, needsConfirm: false }; // 404/410/...: the page answered, not a route problem
  if (status >= 500 || status === 408) return { cls: 'transient', needsConfirm: true };
  if (CONNECT_CODES.has(errCode(e)) || /ECONNREFUSED|ECONNRESET|fetch failed|connect/i.test(msg)) return { cls: 'blocked_us', needsConfirm: true };
  return { cls: 'transient', needsConfirm: true }; // timeouts and unknowns
}

/**
 * Final class. `probe(url)` is the second-IP try (one request through the proxy chain), resolving
 * {ok:boolean, status?:number}. Without a probe a confirm-needed failure stays 'transient' (never "down"):
 * saying "down" without a second IP is exactly the bug this file exists to prevent.
 * Async; never throws.
 */
async function classifyFailure(e, { probe = null, url = null } = {}) {
  const local = classifyLocal(e);
  if (!local.needsConfirm) return { cls: local.cls, confirmed: false, probed: false };
  if (typeof probe !== 'function' || !url) return { cls: local.cls === 'blocked_us' ? 'blocked_us' : 'transient', confirmed: false, probed: false };
  let p;
  try { p = await probe(url); } catch (_) { return { cls: local.cls === 'blocked_us' ? 'blocked_us' : 'transient', confirmed: false, probed: false }; } // probe itself broke: inconclusive, never "down"
  if (!p || p.noProxy) return { cls: local.cls === 'blocked_us' ? 'blocked_us' : 'transient', confirmed: false, probed: false }; // no key / credits: no second IP, never "down"
  if (p.ok) return { cls: local.cls === 'blocked_us' ? 'blocked_us' : 'transient', confirmed: true, probed: true }; // answered from the second IP
  return { cls: 'down', confirmed: true, probed: true };                                                                // failed from both
}

/**
 * The second-IP question is "does this host answer from elsewhere", not "can the proxy run our heavy query"
 * (measured 2026-12-05: a nytimes prefix scan through ScrapingBee timed out at 60s while the same hosts' light
 * endpoints answered in 1-3s). Index hosts probe a light endpoint; other URLs probe as given.
 */
function probeUrlFor(url) {
  const u = String(url || '');
  if (/^https?:\/\/index\.commoncrawl\.org\//i.test(u)) return 'https://index.commoncrawl.org/collinfo.json';
  if (AC.isArchiveIndexUrl(u)) return 'https://web.archive.org/cdx/search/cdx?url=example.com&limit=1&output=txt';
  return u;
}

/**
 * Default second-IP probe: ONE request through the sanctioned ScrapingBee wrapper (scraper.js
 * fetchWithScrapingBee: sb-switch, credit guard, spend telemetry), never a raw provider call.
 * The caller injects the wrapper: this file must never require scraper.js (the digest / nightly row loads it;
 * tests/unit/morning-digest-action.test.mjs scans its requires).
 * {noProxy:true} (no key, credits low, switch off) = no second IP was available: inconclusive, never "down".
 */
function makeProxyProbe({ fetchViaProxy }) {
  if (typeof fetchViaProxy !== 'function') throw new Error('makeProxyProbe needs fetchViaProxy (scraper.js fetchWithScrapingBee)');
  return async (url) => {
    const fetchSb = fetchViaProxy;
    let skipped = null;
    const got = await fetchSb(probeUrlFor(url), { renderJs: false, onSkip: (why) => { skipped = why; } });
    if (skipped) return { ok: false, noProxy: true, skipped };
    return { ok: !!(got && typeof got.content === 'string' && got.content.length > 0) };
  };
}

/**
 * One confirmation per (method) per cache: the breaker opening for a method is probed once,
 * later opens in the same process reuse the answer for `ttlMs`.
 */
async function confirmMethodFailure(method, e, { probe, url, cache = null, now = Date.now, ttlMs = 10 * 60000 } = {}) {
  const ck = `${method}|${classifyLocal(e).cls}`; // a different local symptom never reuses another's confirmation
  const hit = cache && cache[ck];
  if (hit && now() - hit.at < ttlMs) return hit.result;
  const result = await classifyFailure(e, { probe, url });
  if (cache && result.probed) cache[ck] = { at: now(), result }; // only a real second-IP answer is worth reusing
  return result;
}

// ---- Reading the class back out of a ledger error string ----
// Writers prefix real errors: '[index_down_this_run] WAYBACK_CDX blocked_us: <message>' or
// '<METHOD> <class>: <message>'. Typed blocks from BRO-8000/8808 keep their own names.
const TAG_RE = /(?:^|\]\s+|\s)(?:[A-Z_]+\s+)?(down|blocked_us|auth_required|rate_limited|transient): /;
function failureClassFromError(err) {
  const s = String(err || '');
  if (!s) return null;
  if (/^\s*(?:\[index_down_this_run\]\s+\w+\s+)?archive_auth_required/.test(s)) return 'auth_required';
  if (/^\s*(?:\[index_down_this_run\]\s+\w+\s+)?index_ip_blocked/.test(s)) return 'blocked_us';
  if (/^\s*serp_unavailable\b/.test(s)) return 'down'; // SERP already runs through the proxy chain: its failure is the second-IP answer
  if (/^\s*no_serp_key\b/.test(s)) return 'auth_required';
  const m = TAG_RE.exec(s.slice(0, 80));
  return m ? m[1] : null;
}
/**
 * The class worth writing into a ledger error, or null. BRO-8808: gap-route-exhaustion reads a 'blocked_us' tag as
 * proof of an access problem (never an outage), so it is only written when a second IP really answered; an
 * unconfirmed blocked_us (no probe, no proxy, probe threw, or a local-only guess) stays untagged. Pure.
 */
function ledgerClass(result) {
  if (!result || !result.cls) return null;
  if (result.cls === 'blocked_us' && !result.confirmed) return null;
  return result.cls;
}
/** '<class>: ' prefix for an error message, or '' when unclassified. */
const classTag = (cls) => (CLASSES.includes(cls) ? `${cls}: ` : '');

module.exports = { CLASSES, CLASS_LABEL, labelFor, METHOD_FAILURE_RULES, classifyLocal, classifyFailure, makeProxyProbe, probeUrlFor, confirmMethodFailure, failureClassFromError, classTag, ledgerClass };
