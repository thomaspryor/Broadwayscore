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
 *  - stopDecision: stop at the cap, after maxPasses, after a pass that
 *    attempted nothing, or after two failed pushes.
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
  maxPasses: 4, // 3 clean passes + one for a pass an index outage spoiled
  passGapBaseH: 12,
  passBudgetMin: 600,
  acceptMax: 400,
});
const MAX_FAILED_PUSHES = 2;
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
  // A clean URL_FIND pass needs the paid search: a shard with no SERP left cannot make one.
  return serp.map((s, i) => ({ serp: s, bd: bd[i], runnable: s > 0 }));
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
 *          lastPassAttempted:number|null, failedPushes:number, limited?:boolean}} s
 * @returns {{stop:boolean, why:string|null}}
 */
function stopDecision(s) {
  if (s.failedPushes >= MAX_FAILED_PUSHES) return { stop: true, why: `${s.failedPushes} failed pushes` };
  if (s.spent.serp >= s.caps.serp) return { stop: true, why: `SERP cap reached (${s.spent.serp}/${s.caps.serp}); raise SWEEP_SERP_MAX to continue` };
  if (s.spent.bd >= s.caps.bd) return { stop: true, why: `Bright Data cap reached (${s.spent.bd}/${s.caps.bd}); raise SWEEP_BD_MAX to continue` };
  if (s.limited && s.passesDone >= 1) return { stop: true, why: 'SWEEP_LIMIT run: one bounded pass' };
  if (s.passesDone >= s.maxPasses) return { stop: true, why: `${s.maxPasses} passes done` };
  if (s.passesDone > 0 && s.lastPassAttempted === 0) return { stop: true, why: 'last pass attempted nothing (every review searched 3 times, found, or waiting)' };
  return { stop: false, why: null };
}

/** Hours between the END of pass k (1-based, just finished) and the start of pass k+1: the driver's per-review backoff. */
function passGapHours(passesDone, baseH = DEFAULTS.passGapBaseH) {
  if (passesDone <= 0) return 0;
  return baseH * 2 ** (passesDone - 1);
}

/** When the next pass may start (ms). */
function nextPassAt(state, baseH = DEFAULTS.passGapBaseH) {
  const last = (state.passes || [])[state.passes.length - 1];
  if (!last) return 0;
  return Date.parse(last.endedAt || last.startedAt) + passGapHours(state.passes.length, baseH) * 3600e3;
}

/** The driver env for one shard. Every cap the URL_FIND path reads gets the shard's slice. */
function shardEnv({ slice, parentPid, budgetMin, backoffBaseH, acceptMax, n }) {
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
    // A 0 BD slice must still cap (the driver reads 0 as unlimited): 1 is the floor.
    BD_REQ_BUDGET: String(Math.max(1, slice.bd)),
    GAP_URL_FIND_BD_MAX: String(Math.max(0, slice.bd)),
    GAP_URL_FIND_COOLDOWN_H: String(backoffBaseH),
    GAP_BACKOFF_BASE_H: String(backoffBaseH),
    GAP_RECOVERY_RUN_CEILING: String(perShardAccepts),
    // N processes x their own pacing clock: stretch each so the sum matches one nightly process.
    GAP_URL_FIND_INDEX_GAP_MS: String(require('./gap-url-find').INDEX_MIN_GAP_MS * n),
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
  return { sweepId: id, startedAt: new Date().toISOString(), caps, spent: { serp: 0, bd: 0 }, passes: [], failedPushes: 0, done: false, stopWhy: null };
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

function config(env = process.env) {
  return {
    concurrency: Math.min(LIMITS.concurrency, envInt(env, 'SWEEP_CONCURRENCY', DEFAULTS.concurrency)),
    caps: { serp: envInt(env, 'SWEEP_SERP_MAX', DEFAULTS.serpMax), bd: envInt(env, 'SWEEP_BD_MAX', DEFAULTS.bdMax) },
    limit: envInt(env, 'SWEEP_LIMIT', 0),
    maxPasses: envInt(env, 'SWEEP_MAX_PASSES', DEFAULTS.maxPasses),
    passGapBaseH: envInt(env, 'SWEEP_PASS_GAP_H', DEFAULTS.passGapBaseH),
    passBudgetMin: envInt(env, 'SWEEP_PASS_BUDGET_MIN', DEFAULTS.passBudgetMin),
    acceptMax: envInt(env, 'SWEEP_ACCEPT_MAX', DEFAULTS.acceptMax),
  };
}

module.exports = {
  DEFAULTS, LIMITS, MAX_FAILED_PUSHES,
  shardOf, parseShard, inShard, shardBudgets, shardSpend, stopDecision, passGapHours, nextPassAt,
  shardEnv, shardArgs, progress, progressLine, emptyState, loadState, saveState, config,
};
