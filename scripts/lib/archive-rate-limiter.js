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
 * (<host>.lock via file-lock.js, held for milliseconds, never across a sleep; a lock older than 5s is abandoned and claimed in place).
 * A failure that hits an archive host is typed kind 'rate_limited' (status 429): never down, never blocked_us,
 * never counted by gap-route-exhaustion.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tryAcquireFileLock } = require('./file-lock');

const WAYBACK = 'web.archive.org';
const CC_DATA = 'data.commoncrawl.org';
const CC_INDEX = 'index.commoncrawl.org';
const HOSTS = Object.freeze([WAYBACK, CC_DATA, CC_INDEX]);
// Minimum ms between two requests to the host, across every process on this machine.
// BRO-8862: CC_DATA 150 -> 250ms. The 16-shard sweep (2026-12-06 23:40Z) drew 25 HTTP 403s from data.commoncrawl.org's
// CDN in ten minutes at 150ms; one process at a time never sees them.
// BRO-8898: Wayback 3000 -> 6000 (10/min across every process). At 20/min the 16-shard sweep kept web.archive.org
// refusing this Mac's connections: a 15-min watch 2026-12-07 13:37-13:52Z saw 10 refusals and 900/900s in backoff.
const DEFAULT_GAP_MS = Object.freeze({ [WAYBACK]: 6000, [CC_DATA]: 250, [CC_INDEX]: 1000 });
const BACKOFF_BASE_MS = 60000;
const EVENTS_FILE = 'events.jsonl'; // BRO-8898: one line per refusal, in the state dir
const BACKOFF_MAX_MS = 15 * 60000;
// BRO-8862: data.commoncrawl.org sheds load in short bursts; a 15-min pause would fail every Common Crawl lookup
// as out of time. Its shared backoff starts at 15s and stops doubling at 2 min.
const HOST_BACKOFF = Object.freeze({ [CC_DATA]: Object.freeze({ base: 15000, max: 120000 }) });
// BRO-8862: a low-priority caller (the Wayback prefix lane) only takes a slot when no one is queued ahead of it; it
// polls instead of reserving, so the drivers' exact lookups (high priority, the default) always go first.
const LOW_PRIORITY_POLL_MS = 1000;
// ...but never forever: after this long deferring, the lane queues like everyone else (ship-check: a busy sweep keeps the
// queue full, and a lane that never runs leaves Wayback 'pending_index' on every review).
const LOW_PRIORITY_MAX_DEFER_MS = 60000;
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
const backoffBaseMs = (env = process.env, host = null) => { const n = Number(env.ARCHIVE_RATE_BACKOFF_BASE_MS); return Number.isFinite(n) && n > 0 ? n : ((HOST_BACKOFF[host] || {}).base || BACKOFF_BASE_MS); };
const backoffMaxMs = (env = process.env, host = null) => { const n = Number(env.ARCHIVE_RATE_BACKOFF_MAX_MS); return Number.isFinite(n) && n > 0 ? n : ((HOST_BACKOFF[host] || {}).max || BACKOFF_MAX_MS); };

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run fn(state) -> newState under the host's lock. Returns fn's second value. */
async function withState(host, fn, { dir = stateDir(), sleep = defaultSleep, now = Date.now } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, `${host}.lock`);
  const file = path.join(dir, `${host}.json`);
  const t0 = now();
  let release = null;
  for (;;) {
    // file-lock.js: stale locks are claimed in place under a steal gate (never unlink-then-wx), release checks ownership.
    release = tryAcquireFileLock(lock, { staleMs: 1000, abandonedMs: LOCK_STALE_MS });
    if (release) break;
    if (now() - t0 > LOCK_WAIT_MS) throw new Error(`archive-rate lock busy for ${host}`);
    await sleep(5 + Math.floor(Math.random() * 20));
  }
  try {
    let state = {};
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* first use or torn file: start clean */ }
    const [next, out] = fn({ nextSlotMs: 0, backoffUntilMs: 0, backoffMs: 0, ...state });
    if (next) { const tmp = `${file}.${process.pid}.part`; fs.writeFileSync(tmp, JSON.stringify(next)); fs.renameSync(tmp, file); }
    return out;
  } finally { release(); }
}

/** An Error typed as the shared limiter pausing us (kind rate_limited, status 429). */
function rateLimitedError(host, detail, extra = {}) {
  const e = new Error(`rate_limited: ${host} ${detail}`);
  e.kind = 'rate_limited'; e.rateLimited = true; e.status = 429; e.host = host;
  return Object.assign(e, extra);
}

// BRO-9244: how often a depth-capped caller re-checks the queue while it holds back (it never reserves while waiting).
const QUEUE_CAP_POLL_MS = 2000;
const QUEUE_CAP_JITTER_MS = 750;

/**
 * Take the host's next slot (reserve first, then sleep, so concurrent callers queue at the gap).
 * Resolves {slotMs, waitedMs}. When the wait (queue or shared backoff) would exceed maxWaitMs nothing is
 * reserved and a rate_limited error with .waitTooLong is thrown.
 * BRO-9244: maxQueueMs (optional) caps how deep this caller lets the shared queue get. While its slot would be more than
 * maxQueueMs away it holds back WITHOUT reserving (re-checking every QUEUE_CAP_POLL_MS, the time counted against
 * maxWaitMs), so a bulk pool can never stack the queue past what a short-budget reader (ARCHIVE, 90s) accepts. The check
 * and the reservation happen under the same lock, so the cap is exact; FIFO order and the gap among reservations are
 * unchanged and the state file gains no field (old-code processes on the same file keep working as before).
 */
async function acquire(host, { gapMs = gapMsFor(host), maxWaitMs = Infinity, maxQueueMs = null, now = Date.now, sleep = defaultSleep, dir = stateDir(), env = process.env, priority = 'high' } = {}) {
  if (disabled(env) || !host) return { slotMs: now(), waitedMs: 0 };
  const capQ = Number.isFinite(maxQueueMs) && maxQueueMs > 0 ? maxQueueMs : null;
  if (priority === 'low') {
    // BRO-8862: wait for an idle queue (next slot within one gap of now, no backoff), then take the slot through the normal
    // (high) path below, which honors maxWaitMs and re-checks a backoff started while sleeping. Polling counts as waited time.
    const t0 = now();
    for (;;) {
      const waited = now() - t0;
      const left = maxWaitMs - waited;
      if (waited >= LOW_PRIORITY_MAX_DEFER_MS) break; // aged: queue normally
      const st = await withState(host, (s) => {
        const t = now();
        return [null, { busyFor: Math.max(t, s.nextSlotMs, s.backoffUntilMs) - t, backoff: s.backoffUntilMs > t }];
      }, { dir, sleep, now });
      if (st.busyFor <= gapMs && !st.backoff) break; // idle: admit now
      const nap = Math.min(st.busyFor, LOW_PRIORITY_POLL_MS) + Math.floor(Math.random() * 200);
      if (nap > left) throw rateLimitedError(host, `low-priority queue, ${Math.ceil(st.busyFor / 1000)}s busy`, { waitTooLong: true, waitMs: st.busyFor });
      await sleep(nap);
    }
    const polled = now() - t0;
    const got = await acquire(host, { gapMs, maxWaitMs: maxWaitMs - polled, maxQueueMs, now, sleep, dir, env, priority: 'high' });
    return { slotMs: got.slotMs, waitedMs: polled + got.waitedMs };
  }
  const t0 = now();
  let res;
  for (;;) {
    const held = now() - t0;
    res = await withState(host, (s) => {
      const t = now();
      const slot = Math.max(t, s.nextSlotMs, s.backoffUntilMs);
      // BRO-8898: the learned gap (raised by refusals, eased by clean streaks) wins over the configured floor.
      const effGap = Math.max(gapMs, s.gapMs || 0);
      if (slot - t > maxWaitMs - held) return [null, { tooLong: slot - t, backoff: s.backoffUntilMs > t }];
      // BRO-9244: hold back, reserve nothing, while taking this slot would leave the queue tail (slot + effective gap)
      // past the cap. An idle queue always admits (a learned gap at or above the cap would otherwise lock the caller out).
      if (capQ !== null && slot > t && slot - t + effGap > capQ) return [null, { overCap: slot - t + effGap - capQ, depth: slot - t }];
      return [{ ...s, nextSlotMs: slot + effGap }, { slot, wait: slot - t }];
    }, { dir, sleep, now });
    if (res.overCap === undefined) break;
    // Capped callers poll independently, so they are not FIFO among themselves: whoever re-checks first once there is room
    // takes it. The random part keeps one caller from losing every race; a caller that still loses until its maxWaitMs runs
    // out is refused (waitTooLong), the same outcome as a queue too deep for its budget.
    const nap = Math.min(res.overCap, QUEUE_CAP_POLL_MS) + Math.floor(Math.random() * QUEUE_CAP_JITTER_MS);
    const left = maxWaitMs - held; // the last nap is clipped to the budget, so a refusal comes only once it is used up
    if (left <= 0) {
      throw rateLimitedError(host, `queue, ${Math.ceil(res.depth / 1000)}s deep (over this caller's ${Math.round(capQ / 1000)}s depth cap)`, { waitTooLong: true, waitMs: res.depth, queueCapped: true, waitedMs: held });
    }
    await sleep(Math.min(nap, left));
  }
  if (res.tooLong !== undefined) {
    // queueCapped: a capped caller refused for queue depth is local pacing (never an upstream refusal: no proxy rescue);
    // a shared backoff is the host refusing us and keeps its meaning. waitedMs: time already spent holding back.
    throw rateLimitedError(host, res.backoff ? `shared backoff, ${Math.ceil(res.tooLong / 1000)}s to wait` : `queue, ${Math.ceil(res.tooLong / 1000)}s to wait`, { waitTooLong: true, waitMs: res.tooLong, waitedMs: now() - t0, ...(capQ !== null && !res.backoff ? { queueCapped: true } : {}) });
  }
  const heldMs = now() - t0; // time spent holding back under the depth cap (0 without one)
  if (res.wait > 0) await sleep(res.wait);
  // A backoff another process started while we slept still pauses us (a reservation made before it is not admission).
  // The abandoned reservation needs no release: reportFailure moved nextSlotMs to the backoff's end, past it.
  let s = null;
  try { s = JSON.parse(fs.readFileSync(path.join(dir, `${host}.json`), 'utf8')); } catch { /* no state file: nothing to honor */ }
  if (s && s.backoffUntilMs > now() && s.backoffUntilMs > res.slot) {
    const spent = heldMs + res.wait;
    // BRO-9244: a refusal here propagates (it used to be swallowed by the read's catch and the request went out in the backoff).
    let again;
    try { again = await acquire(host, { gapMs, maxWaitMs: maxWaitMs - spent, maxQueueMs, now, sleep, dir, env }); } catch (e) {
      if (e && e.rateLimited) e.waitedMs = spent + (e.waitedMs || 0);
      throw e;
    }
    return { slotMs: again.slotMs, waitedMs: spent + again.waitedMs, queuedMs: again.queuedMs };
  }
  // queuedMs: how far ahead the reserved slot was when it was taken (the queue depth this caller joined).
  return { slotMs: res.slot, waitedMs: heldMs + res.wait, queuedMs: res.wait };
}

/**
 * A request to `host` was refused / reset / 503'd: every process pauses it. Doubles 60s -> 15 min only when the failure
 * came after the previous backoff ended (a failure from a request issued before it began is the same incident).
 * Resolves {backoffMs, untilMs}.
 */
async function reportFailure(host, { now = Date.now, dir = stateDir(), env = process.env, reason = null, gapMs = gapMsFor(host, env) } = {}) {
  if (disabled(env) || !host) return { backoffMs: 0, untilMs: 0 };
  const out = await withState(host, (s) => {
    const t = now();
    if (t < s.backoffUntilMs) return [null, { backoffMs: s.backoffMs, untilMs: s.backoffUntilMs, started: false }];
    const backoffMs = s.backoffMs ? Math.min(s.backoffMs * 2, backoffMaxMs(env, host)) : backoffBaseMs(env, host);
    const untilMs = t + backoffMs;
    // BRO-8898: a fixed pace is a guess (10/min still drew a refusal every ~4 min from the 16-shard sweep, 2026-12-07
    // 15:28-15:58Z: 17 refusals, 1320/1800s paused). Each new refusal doubles the shared gap, capped at maxGapMs.
    const learnedGapMs = Math.min(Math.max(gapMs, s.gapMs || 0) * 2, maxGapMs(host, gapMs));
    return [{ ...s, backoffMs, backoffUntilMs: untilMs, nextSlotMs: Math.max(s.nextSlotMs, untilMs), gapMs: learnedGapMs, okStreak: 0 }, { backoffMs, untilMs, started: true, gapMs: learnedGapMs }];
  }, { dir, now });
  // BRO-8898: every refusal is on record (one that starts a backoff, or one absorbed by a running backoff), so the
  // refusal rate is measurable, not only the current state. Best effort: a log fault never fails the request.
  try { fs.appendFileSync(path.join(dir, EVENTS_FILE), JSON.stringify({ ts: new Date(now()).toISOString(), host, reason, started: out.started, backoffMs: out.backoffMs, gapMs: out.gapMs, pid: process.pid }) + '\n'); } catch { /* best effort */ }
  return { backoffMs: out.backoffMs, untilMs: out.untilMs };
}

// BRO-8898: the learned gap never exceeds one request a minute (Wayback) or 8x the configured floor (other hosts),
// and eases back by a quarter after EASE_AFTER_OK answered requests in a row.
const MAX_LEARNED_GAP_MS = Object.freeze({ [WAYBACK]: 60000 });
const maxGapMs = (host, floorMs) => Math.max(floorMs, MAX_LEARNED_GAP_MS[host] || floorMs * 8);
const EASE_AFTER_OK = 30;

/** A request answered: once the backoff window has passed, forget the doubling; a long clean streak eases the learned gap. */
async function reportSuccess(host, { now = Date.now, dir = stateDir(), env = process.env, gapMs = gapMsFor(host, env) } = {}) {
  if (disabled(env) || !host) return;
  try {
    const f = path.join(dir, `${host}.json`);
    const s = JSON.parse(fs.readFileSync(f, 'utf8'));
    // cheap unlocked pre-check: the common case (no backoff, no learned gap above the floor) writes nothing
    if (!(s.gapMs > gapMs) && (!s.backoffMs || now() < s.backoffUntilMs)) return;
  } catch { return; }
  await withState(host, (s) => {
    const t = now();
    let next = null;
    if (s.backoffMs && t >= s.backoffUntilMs) next = { ...s, backoffMs: 0, backoffUntilMs: 0 };
    if (s.gapMs > gapMs && t >= s.backoffUntilMs) {
      const base = next || s;
      const okStreak = (s.okStreak || 0) + 1;
      next = okStreak >= EASE_AFTER_OK ? { ...base, gapMs: Math.max(gapMs, Math.round(s.gapMs * 0.75)), okStreak: 0 } : { ...base, okStreak };
    }
    return [next, null];
  }, { dir, now });
}

const LOAD_CODES = /ECONNREFUSED|ECONNRESET/;
// BRO-8862: on data.commoncrawl.org a dropped socket or a connect that timed out under load is the same "slow down"
// (the sweep's 85 '[index_down_this_run] COMMON_CRAWL fetch failed' breaker openers were these): shared backoff, not the
// breaker. Wayback keeps the narrower set, so a real archive.org outage still reaches its breaker (ship-check).
const CC_DATA_LOAD_CODES = /ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|EPIPE|EAI_AGAIN|other side closed/;
/** True for a fetch() failure that is a refused/reset connect (cause chain included); host widens the set for CC_DATA. Pure. */
function isConnectLoadFailure(e, host = null) {
  const re = host === CC_DATA ? CC_DATA_LOAD_CODES : LOAD_CODES;
  for (let x = e, i = 0; x && i < 4; x = x.cause, i++) if (re.test(String(x.code || '')) || re.test(String(x.message || ''))) return true;
  return false;
}
/** True for the statuses that mean "slow down" from an archive host. Pure.
 * BRO-8862: data.commoncrawl.org's CDN answers 403 when a burst is too fast (the same file read answers a moment later). */
const isLoadStatus = (status, host = null) => status === 503 || status === 429 || (host === CC_DATA && status === 403);
/**
 * BRO-8880: a 503 "Temporarily Offline" on a Wayback matchType=prefix scan is that one heavy query timing out, not the
 * host shedding load: live 2026-12-07 an exact lookup answered in 0.3s at the same moment, and the same scan answered
 * 200 on a retry. Pausing every archive request for up to 15 min on it held the solo lane to 7 queries in 30 min.
 * Pure.
 */
const isPerQueryOverload = (url, status, host) => host === WAYBACK && status === 503 && /[?&]matchType=prefix(?:&|$)/.test(String(url));

/**
 * fetch() through the shared limiter. Archive hosts only; any other url is a plain fetch.
 * A refused/reset connect or a 503/429 reports the shared backoff and throws a typed rate_limited error.
 * opts: {fetchImpl, maxWaitMs, onWait(ms), timeoutMs (signal created AFTER the slot is taken), priority ('low' = prefix lane), limiter overrides for tests}.
 */
// BRO-9244: a Wayback snapshot read answered with the archive's bot-block page is not load. It starts no shared backoff and
// leaves the learned gap alone (both also slow the index lookups, which still answer). The block is noted in its own small
// state file, so snapshot reads in every process on this machine fail at once without a request, and none is sent on to
// the proxy lane. The note expires so one read can notice when the block is lifted.
const SNAPSHOT_BLOCK_TTL_MS = 30 * 60e3;
const SNAPSHOT_BLOCK_FILE = `${WAYBACK}.snapshot-block.json`;
/** True for a Wayback snapshot read: web.archive.org/web/<14-digit ts>[id_]/<url>. Pure. */
function isSnapshotUrl(url) {
  let u; try { u = new URL(String(url)); } catch { return false; }
  return u.hostname.toLowerCase() === WAYBACK && /^\/web\/\d{14}(?:[a-z]{2}_)?\/\S/.test(u.pathname + u.search);
}
/** The typed archive_blocked error while a block is noted, else null (no note, expired or unreadable). */
function snapshotBlockError({ now = Date.now, dir = stateDir() } = {}) {
  let until = 0;
  try { until = Number(JSON.parse(fs.readFileSync(path.join(dir, SNAPSHOT_BLOCK_FILE), 'utf8')).untilMs) || 0; } catch { return null; }
  const left = until - now();
  return left > 0 && left <= SNAPSHOT_BLOCK_TTL_MS ? require('./archive-cdx').archiveBlockedError() : null;
}
/**
 * BRO-9198: when the block was last seen (ms), or null when no block is noted. The note outlives its TTL on purpose: it
 * stands until a snapshot read admitted after it succeeds, so a night whose probes never reached a snapshot still knows.
 */
function snapshotBlockNotedAt({ dir = stateDir() } = {}) {
  let until = 0;
  try { until = Number(JSON.parse(fs.readFileSync(path.join(dir, SNAPSHOT_BLOCK_FILE), 'utf8')).untilMs) || 0; } catch { return null; }
  return until > 0 ? until - SNAPSHOT_BLOCK_TTL_MS : null;
}
/** A snapshot read admitted at `admittedMs` succeeded: drop a note older than it. A block noted since then stands. */
function clearSnapshotBlock(admittedMs, { dir = stateDir() } = {}) {
  const at = snapshotBlockNotedAt({ dir });
  if (at === null || at >= admittedMs) return;
  try { fs.rmSync(path.join(dir, SNAPSHOT_BLOCK_FILE), { force: true }); } catch { /* best effort */ }
}
/** Note the block for every process and log one event. Best effort: a disk fault never changes the error thrown. */
function noteSnapshotBlock(status, { now = Date.now, dir = stateDir() } = {}) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${SNAPSHOT_BLOCK_FILE}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ untilMs: now() + SNAPSHOT_BLOCK_TTL_MS }));
    fs.renameSync(tmp, path.join(dir, SNAPSHOT_BLOCK_FILE));
    fs.appendFileSync(path.join(dir, EVENTS_FILE), JSON.stringify({ ts: new Date(now()).toISOString(), host: WAYBACK, reason: 'archive_blocked', status, started: false, pid: process.pid }) + '\n');
  } catch { /* best effort */ }
}
/** Up to `max` characters of a response's body, read from a clone; what arrived before a read failure is kept. */
async function bodyPrefix(r, max = 20000) {
  let out = '';
  try {
    const reader = r.clone().body.getReader(); const dec = new TextDecoder();
    while (out.length < max) { const { done, value } = await reader.read(); if (done) break; out += dec.decode(value, { stream: true }); }
    reader.cancel().catch(() => {});
  } catch { /* keep the prefix */ }
  return out;
}

async function rateLimitedFetch(url, init = {}, { fetchImpl = globalThis.fetch, maxWaitMs = Infinity, onWait = null, timeoutMs = null, ...lim } = {}) {
  const host = governedHost(url);
  const withSignal = () => (timeoutMs ? { ...init, signal: AbortSignal.timeout(timeoutMs) } : init);
  if (!host) return fetchImpl(url, withSignal());
  const snapshot = isSnapshotUrl(url);
  if (snapshot) { const blocked = snapshotBlockError(lim); if (blocked) throw blocked; }
  // A limiter fault (lock timeout, unwritable state dir) fails OPEN: pacing is lost, the request is not (never an index outage).
  let got; try { got = await acquire(host, { maxWaitMs, ...lim }); } catch (e) {
    // BRO-9244: time spent holding back before a refusal is queue time too (the caller's clock is extended for it).
    if (e && e.rateLimited) { if (e.waitedMs > 0 && onWait) onWait(e.waitedMs); throw (snapshot && snapshotBlockError(lim)) || e; }
    got = { waitedMs: 0 };
  }
  if (got.waitedMs > 0 && onWait) onWait(got.waitedMs);
  if (snapshot) { const blocked = snapshotBlockError(lim); if (blocked) throw blocked; } // a block learned while this read was queued
  const admittedMs = (lim.now || Date.now)();
  init = withSignal(); // the request timeout starts at admission, never while queued
  // index.commoncrawl.org keeps only the pacing: its refusals/503s are the BRO-8808/8822 file-route fallback, not a shared pause.
  const pausable = host !== CC_INDEX;
  let r;
  try { r = await fetchImpl(url, init); } catch (e) {
    if (pausable && isConnectLoadFailure(e, host)) {
      const code = e.cause && e.cause.code ? e.cause.code : 'connect refused/reset';
      const b = await reportFailure(host, { ...lim, reason: code }).catch(() => ({ backoffMs: 0 }));
      throw rateLimitedError(host, `${code} (shared backoff ${Math.round(b.backoffMs / 1000)}s)`, { cause: e });
    }
    throw e;
  }
  if (snapshot && (r.status === 429 || r.status === 403)) {
    const AC = require('./archive-cdx');
    if (AC.isArchiveBotBlock(r.status, await bodyPrefix(r))) {
      noteSnapshotBlock(r.status, lim);
      throw AC.archiveBlockedError(r.status);
    }
  }
  if (pausable && isLoadStatus(r.status, host) && !isPerQueryOverload(url, r.status, host)) {
    const b = await reportFailure(host, { ...lim, reason: `HTTP ${r.status}` }).catch(() => ({ backoffMs: 0 }));
    throw rateLimitedError(host, `HTTP ${r.status} (shared backoff ${Math.round(b.backoffMs / 1000)}s)`, { upstreamStatus: r.status });
  }
  if (r.status < 400) {
    if (snapshot) clearSnapshotBlock(admittedMs, lim);
    await reportSuccess(host, lim).catch(() => {});
  }
  return r;
}

// BRO-8826 (2026-12-10): web.archive.org's index (CDX + availability API) can refuse this Mac's network for days while
// answering every other IP: from 2026-12-09 ~20:00Z each direct query (authenticated too) got the 503 "Temporarily Offline"
// page, the same query through ScrapingBee answered 200, and the 4-shard sweep answered WAYBACK_CDX on 10 of 274 reviews.
// No local pacing fixes another network's block, so a high-priority Wayback index query the limiter refuses (refusal,
// shared backoff or a queue too long for the review) is asked once through the proxy (1 credit, no JS), under a shared
// daily cap. The low-priority prefix lane never uses it (its 6,500-query backlog would eat the cap).
const PROXY_DAILY_CAP_DEFAULT = 1500;
// BRO-9097 (2026-12-11): index.commoncrawl.org refuses this Mac at connect and the ZipNum file fallback on
// data.commoncrawl.org answers S3 "SlowDown" 503 to nearly every read, while the same index query through ScrapingBee
// answers (collinfo 200, "No Captures" 404). Common Crawl index queries get their own lane and cap (CC_PROXY_DAILY_CAP).
const CC_PROXY_DAILY_CAP_DEFAULT = 3000;
// BRO-9097: Wayback snapshot reads (the ARCHIVE strategy: 1 listing + up to 4 snapshot reads a review) get their own lane
// key and cap (ARCHIVE_SNAPSHOT_PROXY_DAILY_CAP), so they never use up the exact-lookup lane the URL_FIND sweep relies on.
const WAYBACK_SNAPSHOT_LANE = 'web.archive.org-snapshot';
const SNAPSHOT_PROXY_DAILY_CAP_DEFAULT = 1500;
/** The proxy lane's daily request cap for a host (ARCHIVE_PROXY_DAILY_CAP for Wayback, CC_PROXY_DAILY_CAP for the CC index; 0 = off). Pure. */
function proxyDailyCap(env = process.env, host = WAYBACK) {
  const isCc = host === CC_INDEX;
  const isSnap = host === WAYBACK_SNAPSHOT_LANE;
  const raw = isCc ? env.CC_PROXY_DAILY_CAP : isSnap ? env.ARCHIVE_SNAPSHOT_PROXY_DAILY_CAP : env.ARCHIVE_PROXY_DAILY_CAP;
  const def = isCc ? CC_PROXY_DAILY_CAP_DEFAULT : isSnap ? SNAPSHOT_PROXY_DAILY_CAP_DEFAULT : PROXY_DAILY_CAP_DEFAULT;
  const n0 = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n0) && n0 >= 0 ? Math.floor(n0) : def;
}
/** True when a Common Crawl index url (a query or collinfo.json) may go through the CC proxy lane. Pure. */
// Under node --test the lane is off unless the test sets CC_PROXY_DAILY_CAP itself: a unit test never pays a live proxy call.
function ccProxyApplies(url, { env = process.env } = {}) {
  if (env.NODE_TEST_CONTEXT && (env.CC_PROXY_DAILY_CAP === undefined || env.CC_PROXY_DAILY_CAP === '')) return false;
  return governedHost(url) === CC_INDEX && proxyDailyCap(env, CC_INDEX) > 0;
}
/** True when the proxy lane may carry this query: a Wayback exact index lookup (never a matchType=prefix scan), a driver's
 * high-priority call (the prefix lane runs 'low' or 'normal'), lane on. Pure. */
function proxyLaneApplies(url, { priority = 'high', env = process.env } = {}) {
  if (priority !== 'high' || proxyDailyCap(env) <= 0) return false;
  if (governedHost(url) !== WAYBACK) return false;
  const u = String(url);
  return /\/cdx\/search\/cdx|\/wayback\/available/.test(u) && !/[?&]matchType=prefix(?:&|$)/.test(u);
}
// BRO-9097 (2026-12-11): the nightly's ARCHIVE strategy reads Wayback snapshots (web/<ts>[id_]/<url>) through the shared
// limiter too; after a few 429s its learned gap sits at 60s and every read queued past 90s (199/201 rate_limited on the
// Dec 11 nightly). A snapshot read the limiter refuses takes the same capped proxy lane as an exact index lookup.
/** True when a Wayback snapshot read may go through the proxy lane (lane on; under node --test only when the test sets the cap). Pure. */
function snapshotProxyApplies(url, { env = process.env } = {}) {
  if (env.NODE_TEST_CONTEXT && (env.ARCHIVE_SNAPSHOT_PROXY_DAILY_CAP === undefined || env.ARCHIVE_SNAPSHOT_PROXY_DAILY_CAP === '')) return false;
  if (proxyDailyCap(env, WAYBACK_SNAPSHOT_LANE) <= 0) return false;
  return isSnapshotUrl(url);
}
/** Take one request from the lane's shared daily budget (<dir>/<host>.proxy.json {day, used}). Resolves {ok, used, cap}. */
// BRO-9244: ARCHIVE_PROXY_LANE_TAG gives a caller its own daily counter (<host>.<tag>.proxy.json) under its own env cap,
// so a long detached sweep can no longer drain the budget the nightly needs (Dec 12: snapshot lane 1500/1500 by 03:37Z,
// nightly ARCHIVE 93/94 rate_limited). Lowercase, keep [a-z0-9-], max 24; empty = the shared untagged counter. Pure.
function proxyLaneTag(env = process.env) {
  return (String((env && env.ARCHIVE_PROXY_LANE_TAG) || '').toLowerCase().match(/[a-z0-9-]+/g) || []).join('').slice(0, 24);
}
/** The state key of a lane's daily counter for this caller. Pure. */
function proxyBudgetKey(host, env = process.env) {
  const tag = proxyLaneTag(env);
  return tag ? `${host}.${tag}.proxy` : `${host}.proxy`;
}
async function takeProxyBudget(host, { now = Date.now, dir = stateDir(), env = process.env } = {}) {
  const cap = proxyDailyCap(env, host);
  if (cap <= 0) return { ok: false, used: 0, cap };
  return withState(proxyBudgetKey(host, env), (s) => {
    const day = new Date(now()).toISOString().slice(0, 10);
    const used = s.day === day ? (s.used || 0) : 0;
    if (used >= cap) return [null, { ok: false, used, cap }];
    return [{ day, used: used + 1 }, { ok: true, used: used + 1, cap }];
  }, { dir, now });
}
/** Give back a slot taken for a call that never reached the proxy (it skipped: breaker, budget, cooldown). */
async function releaseProxyBudget(host, { now = Date.now, dir = stateDir(), env = process.env } = {}) {
  return withState(proxyBudgetKey(host, env), (s) => {
    const day = new Date(now()).toISOString().slice(0, 10);
    return s.day === day && s.used > 0 ? [{ day, used: s.used - 1 }, null] : [null, null];
  }, { dir, now });
}
// The proxy answered exact lookups in 9-15s live (2026-12-10); less time than this left is not worth a credit.
const PROXY_MIN_MS = 6000;
/**
 * Ask a Wayback index url through the proxy. fetchViaProxy = scraper.js fetchWithScrapingBee (its own credit guards,
 * daily breaker and per-run budget still apply). The lane has its own cap and is not gated on a run's allowPaid: that
 * flag governs paid SERP searches, and every Wayback lookup runs in the pooled free stage, so gating on it would switch
 * the lane off everywhere. Resolves the body text; throws (kind 'proxy_unavailable', carrying .direct = the direct error)
 * when the lane is capped, too little time is left, the proxy skips, errors, answers non-200 or runs past timeoutMs, so
 * the caller keeps the direct failure's meaning. A skip gives its cap slot back (no request was made).
 */
// BRO-9097: host = CC_INDEX asks a Common Crawl index url under its own cap. Only a 404 whose body says "No Captures"
// is CC's empty answer (thrown with status 404, ccNoCaptures); any other 404 (bad collection path, collinfo, an SB-side
// 404) is proxy_unavailable, never "no captures" (a wrong empty answer would close a review for good).
async function proxyIndexFetch(url, directErr, { fetchViaProxy, timeoutMs = 20000, now = Date.now, dir = stateDir(), env = process.env, host = WAYBACK } = {}) {
  const fail = (why) => { const e = new Error(`proxy_unavailable: ${why}; direct: ${directErr && directErr.message}`); e.kind = 'proxy_unavailable'; e.direct = directErr; return e; };
  const charged = (why) => { const e = fail(why); e.proxyCharged = true; return e; }; // a request was made (SB bills it)
  const isCc = host === CC_INDEX;
  if (typeof fetchViaProxy !== 'function') throw fail('no proxy');
  if (!(timeoutMs >= PROXY_MIN_MS)) throw fail(`only ${Math.round((timeoutMs || 0) / 1000)}s left`);
  const b = await takeProxyBudget(host, { now, dir, env }).catch(() => ({ ok: false, used: -1, cap: -1 }));
  if (!b.ok) throw fail(`daily cap ${b.used}/${b.cap}`);
  let skipped = null;
  let reached = false; // the first attempt made a request (a later skip must not erase that)
  let extraSlot = false; // the retry's own cap slot
  let timer = null;
  // The proxy request cannot be aborted mid-flight (scraper.js owns its socket); the caller stops waiting at timeoutMs.
  const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs); });
  let got;
  try {
    // BRO-9196: ScrapingBee answers an occasional HTTP 500 that it does not bill; ask once more. Wayback lanes only: on the
    // Common Crawl lane transparentStatus passes the target's own status through, so a 500 there may be the origin's and
    // billed. The retry takes its own cap slot (the spend guard sees every request) and is dropped when no slot or time is left.
    const startedAt = now();
    for (let tryNo = 0; tryNo < 2; tryNo++) {
      let errStatus = null;
      got = await Promise.race([fetchViaProxy(url, { renderJs: false, fallbackFrom: isCc ? 'cc-index-proxy' : host === WAYBACK_SNAPSHOT_LANE ? 'wayback-snapshot-proxy' : 'wayback-index-proxy', ...(isCc || host === WAYBACK ? { transparentStatus: true } : {}), onSkip: (w) => { skipped = w; }, onSbError: (err) => { errStatus = err && err.statusCode; } }), timedOut]);
      if (tryNo === 0) reached = !skipped;
      // BRO-9244: transparent mode relays IA's own 5xx as an answer; it gets the same one retry SB's own 500 did.
      const transient = (!got && errStatus === 500) || (got && !got.timedOut && got.status >= 500);
      if (skipped || isCc || !transient || tryNo === 1 || timeoutMs - (now() - startedAt) < PROXY_MIN_MS) break;
      const b2 = await takeProxyBudget(host, { now, dir, env }).catch(() => ({ ok: false }));
      if (!b2.ok) break;
      extraSlot = true;
    }
  } catch (e) { got = null; } finally { clearTimeout(timer); }
  if (skipped && extraSlot) { await releaseProxyBudget(host, { now, dir, env }).catch(() => {}); throw charged(`proxy skipped on retry (${skipped})`); } // first request was made
  if (skipped) { await releaseProxyBudget(host, { now, dir, env }).catch(() => {}); throw fail(`proxy skipped (${skipped})`); }
  if (got && got.timedOut) throw charged(`proxy slower than ${Math.round(timeoutMs / 1000)}s`);
  const logUse = () => { try { fs.appendFileSync(path.join(dir, EVENTS_FILE), JSON.stringify({ ts: new Date(now()).toISOString(), host, reason: 'proxy_lane', proxyUsed: b.used, cap: b.cap, laneTag: proxyLaneTag(env) || null, pid: process.pid }) + '\n'); } catch { /* best effort */ } };
  if (isCc && got && got.status === 404) {
    if (!/no captures found/i.test(String(got.notFoundBody || '')) || /collinfo\.json/.test(String(url))) throw Object.assign(charged('proxy 404 without "No Captures" (not an empty answer)'), { noRetry: true });
    logUse();
    const e = new Error('HTTP 404 (No Captures, via proxy)'); e.status = 404; e.ccNoCaptures = true; e.proxyCharged = true; throw e;
  }
  // BRO-9244: the Wayback index lane asks with transparentStatus, so IA's own 403 "This type of CDX query requires
  // authorization" comes back as an answer (opaque mode relayed it as SB's uncharged HTTP 500, and the caller kept the
  // direct rate_limited error: 20/24 of the Dec 13 nightly's ARCHIVE rate_limited rows were theguardian.com and
  // womanaroundtown.com, whose CDX IA refuses without auth). The typed archive_auth_required error is a blocked route.
  if (host === WAYBACK && got && got.status != null && got.status !== 200) {
    const AC = require('./archive-cdx');
    if (AC.classifyArchiveResponse(got.status, got.targetBody)) { logUse(); throw Object.assign(AC.authRequiredError(url), { proxyCharged: true, noRetry: true }); }
    // BRO-9328: IA answers a CDX lookup for a site it excludes (womanaroundtown.com) with 403 and an EMPTY body. Direct,
    // that is "CDX HTTP 403" (a refused route gap-route-exhaustion counts); relayed, it fell through to "proxy returned
    // nothing" and the caller kept rate_limited, so the row retried every night (7/16 of the Dec 14 nightly's ARCHIVE
    // rate_limited rows). The relayed answer now reads the same as the direct one. A 403 WITH a body stays a proxy miss.
    if (got.status === 403 && !String(got.targetBody || '').trim() && !String(got.content || '').trim() && AC.isArchiveIndexUrl(url)) {
      logUse();
      const e = new Error('CDX HTTP 403 (via proxy, empty body: the archive excludes this site)');
      throw Object.assign(e, { status: 403, indexRefused: true, proxyCharged: true, noRetry: true });
    }
  }
  if (!got || typeof got.content !== 'string' || (got.status != null && got.status !== 200)) throw charged('proxy returned nothing');
  logUse();
  return got.content;
}

// BRO-9244: the depth cap the nightly's URL_FIND pool puts on its own Wayback reads (ARCHIVE_URL_FIND_QUEUE_CAP_MS; unset,
// empty or 0 = off). The nightly sets it; a detached sweep or the prefix lane run without it. Pure.
function urlFindQueueCapMs(env = process.env) {
  const n = Number(env.ARCHIVE_URL_FIND_QUEUE_CAP_MS);
  return env.ARCHIVE_URL_FIND_QUEUE_CAP_MS !== undefined && env.ARCHIVE_URL_FIND_QUEUE_CAP_MS !== '' && Number.isFinite(n) && n > 0 ? n : null;
}

/** The env for a child that must not inherit the URL_FIND depth cap (the nightly's Wayback prefix lane). Pure. */
function withoutUrlFindQueueCap(env) {
  const out = { ...env };
  delete out.ARCHIVE_URL_FIND_QUEUE_CAP_MS;
  return out;
}

module.exports = { QUEUE_CAP_POLL_MS, QUEUE_CAP_JITTER_MS, urlFindQueueCapMs, withoutUrlFindQueueCap, EVENTS_FILE, HOST_BACKOFF, LOW_PRIORITY_POLL_MS, LOW_PRIORITY_MAX_DEFER_MS, WAYBACK, CC_DATA, CC_INDEX, HOSTS, DEFAULT_GAP_MS, BACKOFF_BASE_MS, BACKOFF_MAX_MS, governedHost, gapMsFor, acquire, reportFailure, reportSuccess, rateLimitedError, isConnectLoadFailure, isLoadStatus, isPerQueryOverload, SNAPSHOT_BLOCK_TTL_MS, SNAPSHOT_BLOCK_FILE, isSnapshotUrl, snapshotBlockError, snapshotBlockNotedAt, rateLimitedFetch, stateDir, disabled, PROXY_DAILY_CAP_DEFAULT, CC_PROXY_DAILY_CAP_DEFAULT, proxyDailyCap, proxyLaneApplies, ccProxyApplies, snapshotProxyApplies, WAYBACK_SNAPSHOT_LANE, SNAPSHOT_PROXY_DAILY_CAP_DEFAULT, takeProxyBudget, releaseProxyBudget, proxyLaneTag, proxyBudgetKey, PROXY_MIN_MS, proxyIndexFetch };
