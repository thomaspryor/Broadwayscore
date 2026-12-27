'use strict';
/**
 * gap-url-find-sweep.js (lib) — BRO-8739: the pure decisions behind
 * scripts/gap-url-find-sweep.js, the one-off full-backlog link search.
 *
 * The nightly runs ~50 URL_FIND items a night (one process, a time slice of
 * the run), so 2,685 historic reviews x 3 clean passes (gap-route-exhaustion
 * K=3) took 30+ nights before gap-terminal could close any. The sweep runs the
 * same driver as N shard processes at once, each over a disjoint slice of the
 * reviews (reviewKey hash), each with its own slice of one hard spend cap.
 *
 *  - shardOf / parseShard / inShard: a review belongs to exactly one shard, so
 *    no two shard processes ever plan (or write) the same review file.
 *  - shardBudgets: split what is left of the sweep-wide caps across N shards;
 *    the shard slices never sum to more than the remainder (the driver's own
 *    per-process SERP_QUERY_BUDGET / BD_REQ_BUDGET enforce each slice).
 *  - stopDecision: stop at the cap, after maxPasses, after two passes in a
 *    row that attempted nothing, or (as a failure, never "finished") after
 *    two failed pushes or two rounds with a failed shard.
 *  - rounds: a pass is 60-minute rounds; the run lock is held one round at a
 *    time, rounds never overlap the nightly's lock window, and with a show in
 *    its opening window the sweep yields 20 minutes between rounds.
 *  - reconcileInFlight: a round is reserved in the checkpoint before it
 *    starts, so a crash books its spend (summary, else whole slice) on resume.
 *  - passGapHours: when the next pass may start. The driver's per-review
 *    backoff (gap-plan-order backoffGate) doubles after every no-gain pass, so
 *    pass k+1 starts baseH * 2^(k-1) after pass k ENDED (12h, then 24h): every
 *    review of pass k was tried before it ended, so all are out of backoff by
 *    then. 3 passes fit in ~2 days and no review is retried inside its backoff.
 *  - progress: counts for the every-100-items report, from ledger rows.
 * Pure (fs only in loadState/saveState).
 */
const crypto = require('crypto');

const DEFAULTS = Object.freeze({
  concurrency: 4,
  serpMax: 3000, // ~ $2.70 at 10 credits x $0.00009 a credit
  bdMax: 300,
  maxPasses: 3, // 2 clean passes (URL_FIND k, owner 2026-12-08) + one for a pass an index outage spoiled
  passGapBaseH: 12,
  roundMin: 60, // the run lock is held one round at a time (opening-window lane and nightly get it between)
  acceptMax: 400,
});
const MAX_FAILED_PUSHES = 2;
const MAX_FAILED_ROUNDS = 2;
const LIMITS = Object.freeze({ concurrency: 16 });

/** Stable shard index 0..n-1 for a reviewKey (sha1, first 8 hex digits). */
function shardOf(reviewKey, n) {
  if (!(Number.isInteger(n) && n >= 1)) throw new Error(`shardOf: n must be a positive integer, got ${n}`);
  const h = crypto.createHash('sha1').update(String(reviewKey)).digest('hex');
  return parseInt(h.slice(0, 8), 16) % n;
}

/** '2/4' -> {i:2, n:4}; null for empty; throws on anything malformed (a typo must never run unsharded). */
function parseShard(spec) {
  if (spec == null || spec === '') return null;
  const m = /^(\d+)\/(\d+)$/.exec(String(spec).trim());
  if (!m) throw new Error(`--shard must be i/N (e.g. 0/4), got "${spec}"`);
  const i = Number(m[1]); const n = Number(m[2]);
  if (!(n >= 1 && n <= LIMITS.concurrency) || !(i >= 0 && i < n)) throw new Error(`--shard ${spec}: need 0 <= i < N <= ${LIMITS.concurrency}`);
  return { i, n };
}

function inShard(reviewKey, shard) {
  return !shard || shardOf(reviewKey, shard.n) === shard.i;
}

/**
 * Per-shard budget slices of what is left of the sweep-wide caps. Never 0 for
 * a shard that runs (the driver reads 0 as "no cap"): a shard whose slice
 * would be 0 is not started at all (runnable=false).
 * @param {{serp:number, bd:number}} caps sweep-wide caps
 * @param {{serp:number, bd:number}} spent spent so far (all passes)
 * @param {number} n shards
 * @returns {{serp:number, bd:number, runnable:boolean}[]}
 */
function shardBudgets(caps, spent, n) {
  const left = (c, s) => Math.max(0, Math.floor(c) - Math.ceil(s || 0));
  const split = (total) => Array.from({ length: n }, (_, i) => Math.floor(total / n) + (i < total % n ? 1 : 0));
  const serp = split(left(caps.serp, spent.serp));
  const bd = split(left(caps.bd, spent.bd));
  // A clean URL_FIND pass needs the paid search: a shard with no SERP left cannot make one. A shard
  // with no Bright Data left does not run either: the driver reads BD_REQ_BUDGET=0 as unlimited and a
  // floor of 1 per shard could overrun the cap by N (ship-check).
  return serp.map((s, i) => ({ serp: s, bd: bd[i], runnable: s > 0 && bd[i] > 0 }));
}

/**
 * What one shard spent. A shard that left no summary (killed) is booked at its
 * whole slice, so the sweep-wide cap can never be overrun by unknown spend.
 */
function shardSpend(summary, slice) {
  if (summary && summary.spend) return { serp: summary.spend.serp || 0, bd: summary.spend.bd || 0 };
  return { serp: slice.serp, bd: slice.bd };
}

/**
 * @param {{spent:{serp:number,bd:number}, caps:{serp:number,bd:number}, passesDone:number, maxPasses:number,
 *          idlePasses:number, failedPushes:number, failedRounds?:number, limited?:boolean}} s
 * @returns {{stop:boolean, why:string|null, failure:boolean}} failure: stopped on an error, never "finished"
 */
function stopDecision(s) {
  const out = (why, failure = false) => ({ stop: true, why, failure });
  if (s.failedPushes >= MAX_FAILED_PUSHES) return out(`${s.failedPushes} failed pushes`, true);
  if ((s.failedRounds || 0) >= MAX_FAILED_ROUNDS) return out(`${s.failedRounds} rounds with a failed shard in a row`, true);
  if (s.spent.serp >= s.caps.serp) return out(`SERP cap reached (${s.spent.serp}/${s.caps.serp}); raise SWEEP_SERP_MAX to continue`);
  if (s.spent.bd >= s.caps.bd) return out(`Bright Data cap reached (${s.spent.bd}/${s.caps.bd}); raise SWEEP_BD_MAX to continue`);
  if (s.limited && s.passesDone >= 1) return out('SWEEP_LIMIT run: one bounded pass');
  if (s.passesDone >= s.maxPasses) return out(`${s.maxPasses} passes done`);
  // One idle pass can be reviews still inside a longer backoff (an older no-gain streak): two in a row cannot.
  if ((s.idlePasses || 0) >= 2) return out('two passes in a row attempted nothing (every review exhausted after 2 clean passes, found, or parked)');
  return { stop: false, why: null, failure: false };
}

/**
 * A round's shard results: failed when a shard exited non-zero for any reason other than our own
 * SIGTERM, or its summary carries an error. A failed shard's attempted=0 must never read as "idle".
 */
function roundFailed(shards, { stopping = false } = {}) {
  return shards.some((x) => !x.skipped && ((x.exit !== 0 && !(stopping && x.exit === 143)) || (x.summary && x.summary.error && !(stopping && /SIGTERM/.test(x.summary.error)))));
}

/**
 * Minutes a round may run now so its shards end before the nightly's lock window (the nightly records
 * 'busy' and skips the night if it finds the lock held). 0 = wait. overheadMin covers planning before the
 * driver's clock starts and checkpoints after it.
 */
function roundBudgetMin(roundMin, { now = new Date(), overheadMin = 15, wouldReach = require('./gap-recovery-opening-window').runWouldReachNightly } = {}) {
  for (let b = roundMin; b >= 10; b -= 5) if (!wouldReach(now, b + overheadMin)) return b;
  return 0;
}

/**
 * Book a round a crash interrupted (state.inFlight written before the shards started): a shard summary
 * on disk gives its real spend, a missing one its whole slice. Pure apart from readSummary.
 */
function reconcileInFlight(state, readSummary) {
  const f = state.inFlight;
  if (!f) return null;
  const booked = { serp: 0, bd: 0 };
  for (const sh of f.shards || []) {
    const used = shardSpend(readSummary(sh.summaryPath), sh.slice);
    booked.serp += used.serp; booked.bd += used.bd;
  }
  state.spent.serp += booked.serp; state.spent.bd += booked.bd;
  state.inFlight = null;
  return booked;
}

/** Hours between the END of pass k (1-based, just finished) and the start of pass k+1: the driver's per-review backoff. */
function passGapHours(passesDone, baseH = DEFAULTS.passGapBaseH) {
  if (passesDone <= 0) return 0;
  return baseH * 2 ** (passesDone - 1);
}

/** When the next pass may start (ms). */
function nextPassAt(state, baseH = DEFAULTS.passGapBaseH, { now = false } = {}) {
  if (now) return 0; // --now: start immediately; per-review backoff (baseH in shardEnv) is untouched
  const last = (state.passes || [])[state.passes.length - 1];
  if (!last) return 0;
  return Date.parse(last.endedAt || last.startedAt) + passGapHours(state.passes.length, baseH) * 3600e3;
}

/** Per-review backoff base: the pass gap, except 0 (meaning "no wait between passes") keeps the default backoff. */
function backoffBaseH(passGapBaseH) {
  return passGapBaseH > 0 ? passGapBaseH : DEFAULTS.passGapBaseH;
}

const SHARD_SB_CREDIT_BUDGET = 4000;
/** The driver env for one shard. Every cap the URL_FIND path reads gets the shard's slice. */
function shardEnv({ slice, parentPid, budgetMin, backoffBaseH, acceptMax, n, noWait = false }) {
  const perShardAccepts = Math.max(1, Math.ceil(acceptMax / n));
  return {
    GAP_RECOVERY_RUN_LOCK_PARENT: String(parentPid), // children run under the sweep's run lock
    GAP_RECOVERY_LANE: '1', // no pending-push retry / orphan adoption in parallel (the sweep drains them after the pass)
    GAP_RECOVERY_DISABLE_BROWSER: '1', // one Chrome per machine; N shards must not fight over it
    GAP_RECOVERY_NO_PUBLISH: '1', // the sweep publishes the ledger once per pass
    TIME_BUDGET_MIN: String(budgetMin),
    GAP_URL_FIND_SLICE_MIN: String(budgetMin), // the whole shard run is URL_FIND
    SERP_QUERY_BUDGET: String(slice.serp),
    GAP_URL_FIND_SERP_MAX: String(slice.serp),
    GAP_URL_FIND_MAX_PER_RUN: String(slice.serp), // every item a full (paid-search) slot: only those make a clean pass
    GAP_URL_FIND_FREE_MAX_PER_RUN: '0',
    BD_REQ_BUDGET: String(slice.bd), // > 0: shardBudgets never runs a shard with a 0 slice
    GAP_URL_FIND_BD_MAX: String(Math.max(0, slice.bd)),
    GAP_URL_FIND_COOLDOWN_H: String(backoffBaseH),
    GAP_BACKOFF_BASE_H: String(backoffBaseH),
    GAP_RECOVERY_RUN_CEILING: String(perShardAccepts),
    // BRO-8826: the N processes share ONE cross-process limiter per archive host (archive-rate-limiter.js: >= 3s between
    // web.archive.org requests across all shards, shared backoff on refusal), so each keeps the nightly per-process gap.
    // (The old N x 4s per-process stretch made a review wait ~64s a query and run out its method budget: 28/73 method_time_budget.)
    GAP_URL_FIND_INDEX_GAP_MS: String(require('./gap-url-find').INDEX_MIN_GAP_MS),
    // BRO-9097: the archive proxy lanes (Wayback + Common Crawl index, 1 SB credit a query, own daily caps) draw on scraper.js's
    // per-process SB_CREDIT_BUDGET (default 250): a 60-min shard spent it in minutes and the lanes went silent. The daily
    // caps (ARCHIVE_PROXY_DAILY_CAP / CC_PROXY_DAILY_CAP) are the real bound; this is the per-shard runaway guard.
    SB_CREDIT_BUDGET: String(SHARD_SB_CREDIT_BUDGET),
    // BRO-9097 (owner 2026-12-09, "one-off big batch"): SWEEP_NO_WAIT=1 searches every due review now, ignoring the
    // per-review backoff and cooldowns (a manual override, GAP_URL_FIND_COOLDOWN_H=0), so two passes run back to back.
    ...(noWait ? { GAP_URL_FIND_COOLDOWN_H: '0', GAP_BACKOFF_BASE_H: '0.01', GAP_NON_EVIDENCE_COOLDOWN_MIN: '0' } : {}),
  };
}

/** Driver argv for one shard. */
function shardArgs({ i, n, limit, summaryPath }) {
  const per = limit ? Math.max(1, Math.ceil(limit / n)) : 0;
  return ['--historic-only', '--strategy=URL_FIND', `--shard=${i}/${n}`, `--summary=${summaryPath}`, ...(per ? [`--limit=${per}`] : [])];
}

const URL_FIND_FOUND = new Set(['found', 'found_unreadable', 'more_candidates']);
const GAIN = new Set(['pending_push', 'recovered']);

/**
 * Progress counts over the ledger rows this sweep wrote (ts >= sinceMs).
 * serpRan is a lower bound on paid queries (one row whose SERP answered = >= 1 query).
 */
function progress(rows, sinceMs) {
  const out = { items: 0, clean: 0, linksFound: 0, recovered: 0, serpRan: 0, keys: new Set(), dupConcurrent: 0 };
  const lastByKey = new Map();
  const RE = require('./gap-route-exhaustion');
  for (const r of rows || []) {
    const t = Date.parse(r.ts || '');
    if (!(t >= sinceMs)) continue;
    if (GAIN.has(r.outcome)) out.recovered++;
    if (r.strategy !== 'URL_FIND') continue;
    out.items++;
    out.keys.add(r.reviewKey);
    const m = (r.detail && r.detail.methods) || {};
    if (Object.values(m).some((s) => URL_FIND_FOUND.has(s))) out.linksFound++;
    if (m.SERP === 'no_candidates' || m.SERP === 'candidates_refused' || URL_FIND_FOUND.has(m.SERP)) out.serpRan++;
    if (RE.cleanAttempt(r).current) out.clean++;
    if (lastByKey.has(r.reviewKey) && r.runId && lastByKey.get(r.reviewKey) !== r.runId) out.dupConcurrent++;
    lastByKey.set(r.reviewKey, r.runId);
  }
  return { ...out, keys: out.keys.size };
}

function progressLine(p, { pass, spent }) {
  return `pass ${pass}: ${p.items} link searches (${p.keys} reviews), ${p.clean} clean, ${p.linksFound} found a link, ${p.recovered} recovered; est. spend serp>=${spent.serp + p.serpRan} (before this pass ${spent.serp}) bd>=${spent.bd}`;
}

function emptyState(id, caps) {
  return { sweepId: id, startedAt: new Date().toISOString(), caps, spent: { serp: 0, bd: 0 }, passes: [], failedPushes: 0, failedRounds: 0, idlePasses: 0, inFlight: null, done: false, stopWhy: null };
}

function loadState(file) {
  const fs = require('fs');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** Atomic (tmp + rename): a kill mid-write never leaves a torn checkpoint. */
function saveState(file, state) {
  const fs = require('fs');
  const path = require('path');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/** Positive-int env reader with a default (0/garbage -> default). */
function envInt(env, k, d) {
  const n = parseInt(env[k], 10);
  return Number.isFinite(n) && n > 0 ? n : d;
}

/** Non-negative int env reader where 0 is meaningful: unset -> default; garbage/negative THROWS (never a silent default). */
function envInt0(env, k, d) {
  const raw = env[k];
  if (raw === undefined || raw === '') return d;
  if (!/^\d+$/.test(String(raw).trim())) throw new Error(`${k}=${JSON.stringify(raw)} is not a non-negative integer`);
  return parseInt(raw, 10);
}

function config(env = process.env) {
  return {
    concurrency: Math.min(LIMITS.concurrency, envInt(env, 'SWEEP_CONCURRENCY', DEFAULTS.concurrency)),
    caps: { serp: envInt(env, 'SWEEP_SERP_MAX', DEFAULTS.serpMax), bd: envInt(env, 'SWEEP_BD_MAX', DEFAULTS.bdMax) },
    limit: envInt(env, 'SWEEP_LIMIT', 0),
    maxPasses: envInt(env, 'SWEEP_MAX_PASSES', DEFAULTS.maxPasses),
    passGapBaseH: envInt0(env, 'SWEEP_PASS_GAP_H', DEFAULTS.passGapBaseH),
    roundMin: Math.max(10, envInt(env, 'SWEEP_ROUND_MIN', DEFAULTS.roundMin)),
    openingYieldMin: envInt(env, 'SWEEP_OPENING_YIELD_MIN', 20),
    acceptMax: envInt(env, 'SWEEP_ACCEPT_MAX', DEFAULTS.acceptMax),
    noWait: env.SWEEP_NO_WAIT === '1',
  };
}

/**
 * Whether a finished runPass row counts as a pass. A pass cut short (interrupted, or stopped by a spend
 * cap) did not search every due review: counting it starts the 12h+ backoff before the rest of the
 * backlog had its first search (2026-12-04: pass 1 hit the 300 BD cap after 886 of ~3,900 reviews and
 * was booked as done). Returns 'pass' | 'interrupted' | 'cap'.
 */
const isCapStop = (why) => /cap reached/.test(String(why || '')); // matches stopDecision's cap reasons
function passOutcome(row) {
  if (row.interrupted) return 'interrupted';
  if (isCapStop(row.stopWhy)) return 'cap';
  return 'pass';
}

/**
 * BRO-8880: minutes of Wayback prefix lane to run in one chunk of the pass gap: up to 30, never past the
 * next pass (msLeft) or into the nightly's lock window (windowMin = roundBudgetMin), 0 = sleep instead. Pure.
 */
function passGapLaneMin({ msLeft, windowMin, disabled = false, maxChunkMin = 30 }) {
  if (disabled) return 0;
  const m = Math.floor(Math.min(maxChunkMin, msLeft / 60e3, windowMin));
  return m >= 2 ? m : 0;
}

/** BRO-8880: after a pass-gap lane chunk (null = none ran), rest instead of re-running when it ran under a minute or stopped early. Pure. */
function passGapShouldRest(lane) {
  return !lane || lane.ms < 60e3 || !!lane.stopped;
}

/**
 * BRO-8898: after the last pass the sweep keeps draining the Wayback prefix queue (the nightly gives it 25 min a night:
 * 5941 queued 2026-12-07 would take months). Stops when the queue is empty, past the drain deadline, or after maxIdle (6)
 * lane runs in a row answered nothing (cached 0). Pure.
 */
function finalDrainNext({ queueLeft, deadlineMs, now, idleStreak, maxIdle = 6 }) {
  if (!(queueLeft > 0)) return 'stop:empty';
  if (now >= deadlineMs) return 'stop:deadline';
  if (idleStreak >= maxIdle) return 'stop:idle';
  return 'run';
}

/** BRO-8898: {cached, left} from the lane's last stdout line ('ran N, cached C, ... L left'), nulls when absent. Pure. */
function parseLaneTail(line) {
  const c = /cached (\d+)/.exec(String(line || '')); const l = /(\d+) (?:left|queued)/.exec(String(line || ''));
  return { cached: c ? Number(c[1]) : null, left: l ? Number(l[1]) : null };
}

module.exports = { finalDrainNext, parseLaneTail, passGapShouldRest, passGapLaneMin,
  DEFAULTS, LIMITS, MAX_FAILED_PUSHES, MAX_FAILED_ROUNDS, passOutcome, isCapStop,
  shardOf, parseShard, inShard, shardBudgets, shardSpend, stopDecision, roundFailed, roundBudgetMin, reconcileInFlight, passGapHours, nextPassAt, envInt0, backoffBaseH,
  shardEnv, shardArgs, progress, progressLine, emptyState, loadState, saveState, config,
};
