'use strict';
/**
 * BRO-8826: one cross-process request limiter per archive host.
 *
 * The URL_FIND sweep runs ~16 driver processes. Each paced itself, but together (plus retries, second-IP
 * confirmations and several queries per review) they burst web.archive.org until it refused connects
 * ("fetch failed", 0/83 answered 2026-12-06 while a direct curl answered in 0.5s). Every request to an archive
 * host now takes a slot from a shared next-slot timestamp, and a connect refusal / reset / 503 starts a shared
 * backoff (60s doubling to 15 min) that every process honors.
 *
 * State per host: <dir>/<host>.json {nextSlotMs, backoffUntilMs, backoffMs}, guarded by an O_EXCL lock file
 * (<host>.lock, held for milliseconds, never across a sleep; a lock older than 5s is a dead holder's and is stolen).
 * A failure that hits an archive host is typed kind 'rate_limited' (status 429): never down, never blocked_us,
 * never counted by gap-route-exhaustion.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const WAYBACK = 'web.archive.org';
const CC_DATA = 'data.commoncrawl.org';
const CC_INDEX = 'index.commoncrawl.org';
const HOSTS = Object.freeze([WAYBACK, CC_DATA, CC_INDEX]);
// Minimum ms between two requests to the host, across every process on this machine.
const DEFAULT_GAP_MS = Object.freeze({ [WAYBACK]: 3000, [CC_DATA]: 150, [CC_INDEX]: 1000 });
const BACKOFF_BASE_MS = 60000;
const BACKOFF_MAX_MS = 15 * 60000;
const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 15000;

// Under `node --test` (NODE_TEST_CONTEXT) a test that reaches the real fetch path must never write the production shared state
// (a refused connect in a test would start a real 60s backoff for every live shard).
const stateDir = (env = process.env) => env.ARCHIVE_RATE_DIR || (env.NODE_TEST_CONTEXT ? path.join(os.tmpdir(), `archive-rate-test-${process.pid}`) : path.join(os.homedir(), '.broadwayscore-state', 'archive-rate'));
const disabled = (env = process.env) => /^(1|true|off)$/i.test(String(env.ARCHIVE_RATE_LIMITER_OFF || ''));

/** The governed host of a url (web.archive.org / archive.org, data.commoncrawl.org, index.commoncrawl.org) or null. Pure. */
function governedHost(url) {
  let h; try { h = new URL(String(url)).hostname.toLowerCase(); } catch { return null; }
  if (h === 'archive.org') return WAYBACK; // the availability API shares the Wayback servers
  return HOSTS.includes(h) ? h : null;
}

function gapMsFor(host, env = process.env) {
  const key = host === WAYBACK ? 'ARCHIVE_RATE_WAYBACK_GAP_MS' : host === CC_DATA ? 'ARCHIVE_RATE_CC_DATA_GAP_MS' : 'ARCHIVE_RATE_CC_INDEX_GAP_MS';
  const n = Number(env[key]);
  return Number.isFinite(n) && n >= 0 && env[key] !== undefined && env[key] !== '' ? n : (DEFAULT_GAP_MS[host] || 1000);
}
const backoffBaseMs = (env = process.env) => { const n = Number(env.ARCHIVE_RATE_BACKOFF_BASE_MS); return Number.isFinite(n) && n > 0 ? n : BACKOFF_BASE_MS; };
const backoffMaxMs = (env = process.env) => { const n = Number(env.ARCHIVE_RATE_BACKOFF_MAX_MS); return Number.isFinite(n) && n > 0 ? n : BACKOFF_MAX_MS; };

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run fn(state) -> newState under the host's lock. Returns fn's second value. */
async function withState(host, fn, { dir = stateDir(), sleep = defaultSleep, now = Date.now } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, `${host}.lock`);
  const file = path.join(dir, `${host}.json`);
  const t0 = now();
  let fd = null;
  for (;;) {
    try { fd = fs.openSync(lock, 'wx'); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lock); continue; } } catch { /* holder released: retry */ }
      if (now() - t0 > LOCK_WAIT_MS) throw new Error(`archive-rate lock busy for ${host}`);
      await sleep(5 + Math.floor(Math.random() * 20));
    }
  }
  try {
    let state = {};
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* first use or torn file: start clean */ }
    const [next, out] = fn({ nextSlotMs: 0, backoffUntilMs: 0, backoffMs: 0, ...state });
    if (next) { const tmp = `${file}.${process.pid}.part`; fs.writeFileSync(tmp, JSON.stringify(next)); fs.renameSync(tmp, file); }
    return out;
  } finally { try { fs.closeSync(fd); } catch { /* */ } try { fs.unlinkSync(lock); } catch { /* */ } }
}

/** An Error typed as the shared limiter pausing us (kind rate_limited, status 429). */
function rateLimitedError(host, detail, extra = {}) {
  const e = new Error(`rate_limited: ${host} ${detail}`);
  e.kind = 'rate_limited'; e.rateLimited = true; e.status = 429; e.host = host;
  return Object.assign(e, extra);
}

/**
 * Take the host's next slot (reserve first, then sleep, so concurrent callers queue at the gap).
 * Resolves {slotMs, waitedMs}. When the wait (queue or shared backoff) would exceed maxWaitMs nothing is
 * reserved and a rate_limited error with .waitTooLong is thrown.
 */
async function acquire(host, { gapMs = gapMsFor(host), maxWaitMs = Infinity, now = Date.now, sleep = defaultSleep, dir = stateDir(), env = process.env } = {}) {
  if (disabled(env) || !host) return { slotMs: now(), waitedMs: 0 };
  const res = await withState(host, (s) => {
    const t = now();
    const slot = Math.max(t, s.nextSlotMs, s.backoffUntilMs);
    if (slot - t > maxWaitMs) return [null, { tooLong: slot - t, backoff: s.backoffUntilMs > t }];
    return [{ ...s, nextSlotMs: slot + gapMs }, { slot, wait: slot - t }];
  }, { dir, sleep, now });
  if (res.tooLong !== undefined) {
    throw rateLimitedError(host, res.backoff ? `shared backoff, ${Math.ceil(res.tooLong / 1000)}s to wait` : `queue, ${Math.ceil(res.tooLong / 1000)}s to wait`, { waitTooLong: true, waitMs: res.tooLong });
  }
  if (res.wait > 0) await sleep(res.wait);
  // A backoff another process started while we slept still pauses us (a reservation made before it is not admission).
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, `${host}.json`), 'utf8'));
    if (s.backoffUntilMs > now() && s.backoffUntilMs > res.slot) {
      const again = await acquire(host, { gapMs, maxWaitMs, now, sleep, dir, env });
      return { slotMs: again.slotMs, waitedMs: res.wait + again.waitedMs };
    }
  } catch { /* no state file: nothing to honor */ }
  return { slotMs: res.slot, waitedMs: res.wait };
}

/**
 * A request to `host` was refused / reset / 503'd: every process pauses it. Doubles 60s -> 15 min only when the failure
 * came after the previous backoff ended (a failure from a request issued before it began is the same incident).
 * Resolves {backoffMs, untilMs}.
 */
async function reportFailure(host, { now = Date.now, dir = stateDir(), env = process.env } = {}) {
  if (disabled(env) || !host) return { backoffMs: 0, untilMs: 0 };
  return withState(host, (s) => {
    const t = now();
    if (t < s.backoffUntilMs) return [null, { backoffMs: s.backoffMs, untilMs: s.backoffUntilMs }];
    const backoffMs = s.backoffMs ? Math.min(s.backoffMs * 2, backoffMaxMs(env)) : backoffBaseMs(env);
    const untilMs = t + backoffMs;
    return [{ ...s, backoffMs, backoffUntilMs: untilMs, nextSlotMs: Math.max(s.nextSlotMs, untilMs) }, { backoffMs, untilMs }];
  }, { dir, now });
}

/** A request answered: once the backoff window has passed, forget the doubling. */
async function reportSuccess(host, { now = Date.now, dir = stateDir(), env = process.env } = {}) {
  if (disabled(env) || !host) return;
  try {
    const f = path.join(dir, `${host}.json`);
    const s = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!s.backoffMs || now() < s.backoffUntilMs) return; // cheap unlocked pre-check: the common case writes nothing
  } catch { return; }
  await withState(host, (s) => (s.backoffMs && now() >= s.backoffUntilMs ? [{ ...s, backoffMs: 0, backoffUntilMs: 0 }, null] : [null, null]), { dir, now });
}

const LOAD_CODES = /ECONNREFUSED|ECONNRESET/;
/** True for a fetch() failure that is a refused/reset connect (cause chain included). Pure. */
function isConnectLoadFailure(e) {
  for (let x = e, i = 0; x && i < 4; x = x.cause, i++) if (LOAD_CODES.test(String(x.code || '')) || LOAD_CODES.test(String(x.message || ''))) return true;
  return false;
}
/** True for the statuses that mean "slow down" from an archive host. Pure. */
const isLoadStatus = (status) => status === 503 || status === 429;

/**
 * fetch() through the shared limiter. Archive hosts only; any other url is a plain fetch.
 * A refused/reset connect or a 503/429 reports the shared backoff and throws a typed rate_limited error.
 * opts: {fetchImpl, maxWaitMs, onWait(ms), timeoutMs (signal created AFTER the slot is taken), limiter overrides for tests}.
 */
async function rateLimitedFetch(url, init = {}, { fetchImpl = globalThis.fetch, maxWaitMs = Infinity, onWait = null, timeoutMs = null, ...lim } = {}) {
  const host = governedHost(url);
  const withSignal = () => (timeoutMs ? { ...init, signal: AbortSignal.timeout(timeoutMs) } : init);
  if (!host) return fetchImpl(url, withSignal());
  // A limiter fault (lock timeout, unwritable state dir) fails OPEN: pacing is lost, the request is not (never an index outage).
  let got; try { got = await acquire(host, { maxWaitMs, ...lim }); } catch (e) { if (e && e.rateLimited) throw e; got = { waitedMs: 0 }; }
  if (got.waitedMs > 0 && onWait) onWait(got.waitedMs);
  init = withSignal(); // the request timeout starts at admission, never while queued
  // index.commoncrawl.org keeps only the pacing: its refusals/503s are the BRO-8808/8822 file-route fallback, not a shared pause.
  const pausable = host !== CC_INDEX;
  let r;
  try { r = await fetchImpl(url, init); } catch (e) {
    if (pausable && isConnectLoadFailure(e)) {
      const b = await reportFailure(host, lim).catch(() => ({ backoffMs: 0 }));
      throw rateLimitedError(host, `${e.cause && e.cause.code ? e.cause.code : 'connect refused/reset'} (shared backoff ${Math.round(b.backoffMs / 1000)}s)`, { cause: e });
    }
    throw e;
  }
  if (pausable && isLoadStatus(r.status)) {
    const b = await reportFailure(host, lim).catch(() => ({ backoffMs: 0 }));
    throw rateLimitedError(host, `HTTP ${r.status} (shared backoff ${Math.round(b.backoffMs / 1000)}s)`, { upstreamStatus: r.status });
  }
  if (r.status < 400) await reportSuccess(host, lim).catch(() => {});
  return r;
}

module.exports = { WAYBACK, CC_DATA, CC_INDEX, HOSTS, DEFAULT_GAP_MS, BACKOFF_BASE_MS, BACKOFF_MAX_MS, governedHost, gapMsFor, acquire, reportFailure, reportSuccess, rateLimitedError, isConnectLoadFailure, isLoadStatus, rateLimitedFetch, stateDir, disabled };
