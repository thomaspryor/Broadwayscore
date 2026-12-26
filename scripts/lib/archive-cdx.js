/**
 * archive-cdx.js: the one place that knows how the Internet Archive refuses a
 * CDX / availability query without auth (BRO-8000).
 *
 * Since ~2026-11-14 web.archive.org answers CDX queries for some publishers
 * (measured 2026-11-21: nytimes.com, theguardian.com 403; telegraph.co.uk,
 * timeout.com, variety.com, vulture.com, broadwayworld.com answer 200, so it is
 * per-host, not a global auth wall) with
 * 403 "This type of CDX query requires authorization." and the availability API
 * could return {"error":{"code":"upstream_error","message":"query failed with status_code=403"}}
 * (it answered 200 on 2026-11-21).
 * Ten scripts read that as "error" or "no capture" and nothing flagged it for a
 * week. A blocked route is NOT evidence about the page: callers must treat the
 * typed result `archive_auth_required` as "route unavailable", never as
 * "not findable" / "no capture" / abandon.
 *
 * Pure classifier + a thin fetch wrapper (fetch injectable for tests).
 */
'use strict';

const ARCHIVE_AUTH_REQUIRED = 'archive_auth_required';
const AUTH_BODY_RE = /requires authorization|status_code=403/i;
const ARCHIVE_HOST_RE = /^https?:\/\/(?:web\.archive\.org|archive\.org)\/(?:cdx\/|wayback\/available)/i;

/**
 * BRO-8809: IA S3-style keys (https://archive.org/account/s3.php) authorise CDX
 * prefix queries. Returns {Authorization:'LOW <access>:<secret>'} when both env
 * keys are set, else {}. Pure (env injectable).
 */
function iaAuthHeaders(env = process.env) {
  const a = String((env && env.IA_S3_ACCESS_KEY) || '').trim();
  const k = String((env && env.IA_S3_SECRET_KEY) || '').trim();
  return a && k ? { Authorization: `LOW ${a}:${k}` } : {};
}

/** Request headers for a fetch of `url`: base headers plus IA auth ONLY for archive index URLs. */
function archiveRequestHeaders(url, base = {}, env = process.env) {
  return isArchiveIndexUrl(url) ? { ...base, ...iaAuthHeaders(env) } : { ...base };
}

/** True for a Wayback CDX / availability URL. */
function isArchiveIndexUrl(url) { return ARCHIVE_HOST_RE.test(String(url || '')); }

/**
 * Classify an index response. Returns ARCHIVE_AUTH_REQUIRED for the IA auth
 * refusal (403 with the auth body, or a 200/other status carrying the
 * availability API's upstream 403 error), else null. Pure.
 */
function classifyArchiveResponse(status, body) {
  const t = String(body || '').slice(0, 2000);
  if (status === 403 && AUTH_BODY_RE.test(t)) return ARCHIVE_AUTH_REQUIRED;
  if (/"code"\s*:\s*"upstream_error"/.test(t) && /status_code=403/.test(t)) return ARCHIVE_AUTH_REQUIRED;
  return null;
}

// BRO-9244 (2026-12-19): web.archive.org answered every snapshot read from this Mac with a 429 whose page says the system
// was flagged as "suspected abusive bot traffic", while index lookups still answered 200. That is a block on us, lifted
// only by the Internet Archive (info@archive.org), never a speed limit that waiting longer clears.
const ARCHIVE_BLOCKED = 'archive_blocked';
const BOT_BLOCK_BODY_RE = /flagged\s+it\s+as\s+suspected\s+abusive\s+bot\s+traffic/i;
/** True when a 429/403 from web.archive.org is its explicit bot block, not overload. Pure. */
function isArchiveBotBlock(status, body) {
  return (status === 429 || status === 403) && BOT_BLOCK_BODY_RE.test(String(body || '').slice(0, 20000));
}
/** The typed error for a blocked snapshot read. Not rateLimited: no shared backoff, no proxy lane. */
function archiveBlockedError(status = 429) {
  const e = new Error(`${ARCHIVE_BLOCKED}: the Internet Archive refuses snapshot reads as suspected bot traffic`);
  e.kind = ARCHIVE_BLOCKED; e.archiveBlocked = true; e.status = status;
  return e;
}

/** An Error carrying the typed kind so every caller can branch on e.kind. */
function authRequiredError(url) {
  const e = new Error(`${ARCHIVE_AUTH_REQUIRED}: Internet Archive CDX needs authorization (${String(url).slice(0, 80)})`);
  e.status = 403; e.kind = ARCHIVE_AUTH_REQUIRED; e.authRequired = true;
  return e;
}

/**
 * Fetch an archive index URL. Resolves {ok:true,text} | {ok:false,kind,status,message}.
 * kind: 'archive_auth_required' (blocked route, not evidence) | 'rate_limited' (shared limiter / refused-reset-503 backoff, BRO-8826) | 'http_error' | 'network_error'.
 */
async function fetchArchiveIndex(url, { fetchImpl = globalThis.fetch, timeoutMs = 90000, headers = {} } = {}) {
  let r; let text;
  try {
    const init = { headers: archiveRequestHeaders(url, { 'User-Agent': 'BroadwayScorecard/1.0', ...headers }) };
    // BRO-8826: the shared cross-process limiter (a test-injected fetch stays out of the real shared state).
    r = fetchImpl === globalThis.fetch ? await require('./archive-rate-limiter').rateLimitedFetch(url, init, { fetchImpl, timeoutMs, maxWaitMs: timeoutMs }) : await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    text = await r.text();
  } catch (e) {
    if (e && e.rateLimited) return { ok: false, kind: 'rate_limited', status: 429, message: String(e.message).slice(0, 160) };
    return { ok: false, kind: 'network_error', status: null, message: String(e.message).slice(0, 120) }; }
  const kind = classifyArchiveResponse(r.status, text);
  if (kind) return { ok: false, kind, status: r.status, message: authRequiredError(url).message };
  if (!r.ok) return { ok: false, kind: 'http_error', status: r.status, message: `HTTP ${r.status}` };
  return { ok: true, text };
}

/**
 * Drop-in for callers that want text or a throw: throws authRequiredError for
 * the typed refusal, an HTTP/network Error otherwise.
 */
async function fetchArchiveIndexText(url, opts) {
  const r = await fetchArchiveIndex(url, opts);
  if (r.ok) return r.text;
  if (r.kind === ARCHIVE_AUTH_REQUIRED) throw authRequiredError(url);
  const e = new Error(r.message); e.status = r.status || undefined; throw e;
}

/**
 * fetchArchiveIndexText + JSON.parse, for the CDX (output=json) and
 * availability callers (BRO-8099). An empty body (CDX with no captures can
 * answer one) is null. Throws the typed auth error (e.kind ===
 * ARCHIVE_AUTH_REQUIRED), an HTTP/network Error, or a SyntaxError.
 */
async function fetchArchiveIndexJson(url, opts) {
  const text = await fetchArchiveIndexText(url, opts);
  return text.trim() ? JSON.parse(text) : null;
}

// BRO-8808: Common Crawl's index refuses this machine's IP at TCP level (connect refused in ~30ms) while the same
// query via another IP answers. Typed like the IA auth wall: our access problem, not an outage, not evidence.
const INDEX_IP_BLOCKED = 'index_ip_blocked';
const CC_INDEX_HOST_RE = /^https?:\/\/index\.commoncrawl\.org\//i;
const CONNECT_REFUSED_RE = /ECONNREFUSED/;
function isCcIndexUrl(url) { return CC_INDEX_HOST_RE.test(String(url || '')); }
/** True for a fetch() failure that is a refused/reset TCP connect (cause chain included). Pure. */
function isConnectRefused(e) {
  for (let x = e, i = 0; x && i < 4; x = x.cause, i++) if (CONNECT_REFUSED_RE.test(String(x.code || ''))) return true;
  return false;
}
function ipBlockedError(url) {
  const e = new Error(`${INDEX_IP_BLOCKED}: index refuses this IP and no proxy answered (${String(url).slice(0, 80)})`);
  e.kind = INDEX_IP_BLOCKED; e.ipBlocked = true; e.status = 403; // a status makes fetchIndexWithRetry rethrow at once: no paid retries
  return e;
}
/** True for the typed refusal error thrown above (blocked route, not evidence). */
function isArchiveAuthError(e) { return !!e && e.kind === ARCHIVE_AUTH_REQUIRED; }

module.exports = { INDEX_IP_BLOCKED, isCcIndexUrl, isConnectRefused, ipBlockedError, iaAuthHeaders, archiveRequestHeaders, ARCHIVE_AUTH_REQUIRED, isArchiveIndexUrl, classifyArchiveResponse, authRequiredError, ARCHIVE_BLOCKED, isArchiveBotBlock, archiveBlockedError, fetchArchiveIndex, fetchArchiveIndexText, fetchArchiveIndexJson, isArchiveAuthError };
