#!/usr/bin/env node
/**
 * gap-url-find-sweep.js — BRO-8739: one-off full-backlog link search (URL_FIND)
 * over every historic open review, separate from the nightly.
 *
 * The nightly does ~50 link searches a night, so 2,685 historic reviews x 3
 * clean passes (gap-route-exhaustion K=2 since 2026-12-08, was 3; what gap-terminal needs before it can
 * close a review) took 30+ nights. The sweep runs N driver processes at once
 * (gap-recovery-driver.js --shard=i/N --strategy=URL_FIND --historic-only), each
 * over a disjoint reviewKey-hash shard with its own slice of ONE hard spend cap.
 *
 *   node scripts/gap-url-find-sweep.js --detach        # launch, survives the tab (log below)
 *   node scripts/gap-url-find-sweep.js                 # foreground
 *   node scripts/gap-url-find-sweep.js --status        # checkpoint + lock holder
 *   SWEEP_LIMIT=40 node scripts/gap-url-find-sweep.js  # one bounded pass (own state file)
 *
 * Passes: pass k+1 starts 12h, then 24h, after pass k ends (the driver's per-review
 * backoff doubles after every no-gain pass; gap-url-find-sweep lib passGapHours).
 * A pass is rounds of SWEEP_ROUND_MIN (60): the run lock is held one round at a time,
 * no round reaches the nightly's 01:20 lock window, and with a show in its opening
 * window the sweep yields 20 min between rounds. Stops at the cap, after
 * SWEEP_MAX_PASSES, after two idle passes, or (as a failure, resumable) after two
 * failed pushes / rounds with a failed shard. Resumable: re-running picks up the
 * checkpoint; a round is reserved before it starts, so a crash books its spend.
 * One sweep at a time (checkpoint lock).
 * At the end (full sweep only): gap-terminal.js dry run + --owner-batch.
 *
 * Env: SWEEP_CONCURRENCY (4)  SWEEP_SERP_MAX (3000 live SERP queries)  SWEEP_BD_MAX (300 Bright Data requests)
 *      SWEEP_LIMIT (0 = all)  SWEEP_MAX_PASSES (3)  SWEEP_PASS_GAP_H (12)  SWEEP_ROUND_MIN (60)  SWEEP_OPENING_YIELD_MIN (20)
 *      SWEEP_ACCEPT_MAX (400 accepted reviews, split across shards)  SWEEP_STATE_PATH  SWEEP_NO_WAIT (1 = ignore per-review waits, BRO-9097)
 * Log (--detach): ~/Library/Logs/broadwayscore/gap-url-find-sweep.log
 * Exit: 0 ok, 1 failed, 3 kill switch / lock never free.
 */
'use strict';

require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const W = require('./lib/gap-url-find-sweep');
const L = require('./lib/gap-recovery-ledger');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const LOG_FILE = path.join(os.homedir(), 'Library', 'Logs', 'broadwayscore', 'gap-url-find-sweep.log');
const STATE_DIR = process.env.GAP_RECOVERY_STATE_DIR || path.join(os.homedir(), '.broadwayscore-state', 'gap-recovery');
const log = (m) => console.log(`[url-find-sweep ${new Date().toISOString()}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// SIGTERM/SIGINT: forward to the shards (each writes its summary and stops), record the partial
// pass, release the lock and exit resumable (state.done stays false).
const LIVE = new Set();
let STOPPING = null;
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    if (STOPPING) return;
    STOPPING = sig;
    log(`${sig}: stopping ${LIVE.size} shard(s); the checkpoint stays resumable`);
    for (const c of LIVE) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
    if (!LIVE.size) process.exit(143);
  });
}

function statePath(cfg) {
  if (process.env.SWEEP_STATE_PATH) return process.env.SWEEP_STATE_PATH;
  // A bounded test run never touches (or finishes) the real sweep's checkpoint.
  return path.join(STATE_DIR, cfg.limit ? 'url-find-sweep-limited.json' : 'url-find-sweep.json');
}

function publishLedger(tag) {
  const lp = L.ledgerPathDefault();
  if (!L.manualRunShouldPublish({ dryRun: false, ledgerPath: lp, env: { ...process.env, GAP_RECOVERY_RUN_LOCK_PARENT: '' } })) return; // an operator's GAP_RECOVERY_NO_PUBLISH=1 still wins
  try {
    const p = require('./lib/gap-recovery-publish').publishLedgers({ repoDir: ROOT, files: [{ rel: path.join('data', 'audit', 'gap-recovery-attempts.jsonl'), localPath: lp }], message: `data: gap-recovery url-find sweep ledger (${tag}) [skip ci]\n\nBRO-8739 sweep rows, published by plumbing.`, attempts: 3, log });
    log(p.pushed ? `ledger published ${p.commit}` : 'ledger already on origin/main');
  } catch (e) { log(`ledger publish FAILED: ${e.message} (rows stay in ${lp}; the nightly publishes them)`); }
}

/** Take the whole-run lock; while the nightly (or another run) holds it, wait and retry. */
async function takeLock(label, { waitMaxMs = 6 * 3600e3 } = {}) {
  const { acquireRunLock, RunLockBusyError } = require('./lib/recovery-run-lock');
  const until = Date.now() + waitMaxMs;
  for (;;) {
    try { return acquireRunLock(label); } catch (e) {
      if (!(e instanceof RunLockBusyError)) throw e;
      if (Date.now() > until) { log(`${e.message}; gave up waiting`); return null; }
      log(`${e.message}; retrying in 10 min`);
      await sleep(10 * 60e3);
    }
  }
}

function runShard({ i, n, slice, cfg, budgetMin, summaryPath }) {
  const env = { ...process.env, ...W.shardEnv({ slice, parentPid: process.pid, budgetMin, backoffBaseH: W.backoffBaseH(cfg.passGapBaseH), acceptMax: cfg.acceptMax, n, noWait: cfg.noWait }) };
  const args = W.shardArgs({ i, n, limit: cfg.limit, summaryPath });
  log(`shard ${i}/${n} start (${budgetMin} min): serp<=${slice.serp} bd<=${slice.bd} ${args.join(' ')}`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'gap-recovery-driver.js'), ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    LIVE.add(child);
    const pipe = (st) => { let buf = ''; st.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); for (const l of lines) process.stdout.write(`  [s${i}] ${l}\n`); }); };
    pipe(child.stdout); pipe(child.stderr);
    const killer = setTimeout(() => { log(`shard ${i}: over its budget by 30 min, SIGTERM`); child.kill('SIGTERM'); }, (budgetMin + 30) * 60e3);
    child.on('exit', (code, sig) => {
      LIVE.delete(child);
      clearTimeout(killer);
      resolve({ i, exit: code === null ? (sig ? 143 : 1) : code, summary: readSummary(summaryPath), slice });
    });
  });
}

function readSummary(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

/** One round: N shards in parallel under the run lock, at most budgetMin each. Spend reserved in the checkpoint first. */
async function runRound(state, sp, cfg, pass, round, budgetMin) {
  const startedAt = new Date().toISOString();
  const sinceMs = Date.parse(startedAt);
  const budgets = W.shardBudgets(state.caps, state.spent, cfg.concurrency);
  const spentBefore = { ...state.spent };
  const tag = `${state.sweepId}-p${pass}-r${round}-${Date.now()}`; // unique: a resumed round never deletes an earlier summary
  const shardsPlan = budgets.map((slice, i) => ({ i, slice, summaryPath: path.join(STATE_DIR, `url-find-sweep-${tag}-s${i}.json`) })).filter((x) => x.slice.runnable);
  // Crash safety: the round's allowance is booked on resume unless its summaries say otherwise.
  state.inFlight = { pass, round, startedAt, shards: shardsPlan };
  W.saveState(sp, state);
  const lp = L.ledgerPathDefault();
  let reported = 0;
  const poll = setInterval(() => {
    const p = W.progress(L.readRows(lp), sinceMs);
    if (Math.floor(p.items / 100) > Math.floor(reported / 100)) log(W.progressLine(p, { pass, spent: spentBefore }));
    reported = p.items;
  }, 60e3);
  const shards = await Promise.all(shardsPlan.map((x) => runShard({ i: x.i, n: cfg.concurrency, slice: x.slice, cfg, budgetMin, summaryPath: x.summaryPath })));
  clearInterval(poll);
  let attempted = 0;
  for (const x of shards) {
    const used = W.shardSpend(x.summary, x.slice);
    state.spent.serp += used.serp; state.spent.bd += used.bd;
    if (x.summary && (x.summary.pushFailed || x.summary.pushRetryFailed)) state.failedPushes++;
    attempted += x.summary ? (x.summary.attempted || 0) : 0;
  }
  state.inFlight = null;
  // A SIGTERM'd driver writes attempted=0 whatever it did: the ledger is the truth for "did this round work".
  const p = W.progress(L.readRows(lp), sinceMs);
  attempted = Math.max(attempted, p.items);
  const failed = W.roundFailed(shards, { stopping: !!STOPPING });
  state.failedRounds = failed ? (state.failedRounds || 0) + 1 : 0;
  W.saveState(sp, state);
  // Lanes skip pending-push retry: land whatever a shard accepted but could not push.
  let retryPendingExit = null;
  if (!STOPPING) {
    const rp = spawnSync(process.execPath, [path.join(__dirname, 'gap-recovery-driver.js'), '--retry-pending'], { cwd: ROOT, env: { ...process.env, GAP_RECOVERY_RUN_LOCK_PARENT: String(process.pid), GAP_RECOVERY_NO_PUBLISH: '1' }, stdio: 'inherit', timeout: 30 * 60e3 });
    retryPendingExit = rp.status;
    if (rp.status !== 0) { log(`retry-pending exit ${rp.status}`); state.failedPushes++; W.saveState(sp, state); }
  }
  const row = {
    round, startedAt, endedAt: new Date().toISOString(), budgetMin, attempted, failed, retryPendingExit, interrupted: STOPPING || null,
    progress: p, spentTotal: { ...state.spent },
    shards: shards.map((x) => ({ i: x.i, exit: x.exit, slice: x.slice, attempted: x.summary ? x.summary.attempted : null, accepted: x.summary ? x.summary.accepted : null, landed: x.summary ? x.summary.landed : null, spend: x.summary ? x.summary.spend : null, error: x.summary ? x.summary.error || null : 'no summary' })),
  };
  log(`pass ${pass} round ${round} done: ${JSON.stringify({ attempted, failed, spent: state.spent, dupConcurrent: p.dupConcurrent, shards: row.shards.map((x) => `${x.i}:exit${x.exit}/att${x.attempted}${x.error ? `/${x.error}` : ''}`) })}`);
  log(W.progressLine(p, { pass, spent: spentBefore }));
  return row;
}

/** Wait (lock not held) until a round may run without reaching the nightly's lock window; returns its budget. */
async function roundSlot(cfg) {
  for (;;) {
    const b = W.roundBudgetMin(cfg.roundMin);
    if (b > 0) return b;
    log('the nightly lock window is near: waiting 15 min so the nightly never finds the lock held');
    await sleep(15 * 60e3);
  }
}

function openingWindowActive() {
  try {
    const showsPath = process.env.SHOWS_JSON_PATH || (fs.existsSync(path.join(ROOT, 'data', 'shows.json')) ? path.join(ROOT, 'data', 'shows.json') : path.join(os.homedir(), 'broadway-scorecard-data', 'shows.json'));
    const raw = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
    return require('./lib/gap-recovery-opening-window').selectOpeningWindowShows(Array.isArray(raw) ? raw : raw.shows || []).length > 0;
  } catch { return false; }
}

/**
 * BRO-8866: drain the Wayback prefix queue in a gap (lock released, no driver running) at normal priority. Never fails the sweep.
 * BRO-8880: async (was spawnSync, which held SIGTERM for up to 33 min); the lane child is in LIVE so a stop kills it, then the sweep exits.
 * Resolves { ms, stopped } (stopped = the lane's own stop reason, e.g. backoff_exceeds_budget).
 */
function runLaneGap(minutes, why, priority = 'normal') {
  if (!(minutes >= 1) || STOPPING) return Promise.resolve({ ms: 0, stopped: 'skipped' });
  log(`wayback prefix lane (${why}): ${minutes} min`);
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'wayback-prefix-lane.js'), `--budget-min=${minutes}`, `--priority=${priority}`], { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    LIVE.add(child);
    let out = '';
    child.stdout.on('data', (d) => { out = (out + d).slice(-4000); });
    child.stderr.on('data', () => {});
    const killer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* gone */ } }, (minutes + 3) * 60e3);
    child.on('close', (code) => {
      clearTimeout(killer); LIVE.delete(child);
      const last = out.trim().split('\n').slice(-1)[0] || '';
      log(`wayback prefix lane: exit ${code === null ? 'killed' : code}; ${last}`);
      if (STOPPING) process.exit(143);
      const m = last.match(/stopped: (\S+)/);
      resolve({ ms: Date.now() - t0, stopped: m ? m[1] : null, ...W.parseLaneTail(last) });
    });
  });
}

// BRO-8898: the source this process loaded, so the forecast reads the SWEEP_DRAIN_H default actually in effect (not a later edit).
const LOADED_SRC = (() => { try { return fs.readFileSync(__filename, 'utf8'); } catch { return null; } })();
/** BRO-8898: log whether each backlog will actually finish (scripts/backlog-forecast.js). Advisory: never throws or stops the sweep. */
function logForecast(when, drainH = null) {
  try {
    const lines = require('./backlog-forecast').forecastLines({ sweepCode: LOADED_SRC, drainH });
    for (const l of lines) log(`${when}: ${l}`);
  } catch (e) { try { log(`${when}: forecast unavailable: ${e.message}`); } catch { /* never stop the sweep */ } }
}

/**
 * BRO-8898: after the last pass, keep draining the Wayback prefix queue (the nightly gives it 25 min a night) until it is
 * empty, SWEEP_DRAIN_H hours pass (default 336 = 14 days: measured 2026-12-07 at ~480 cached a day against 5860 queued, so 24h left ~5400 to the nightly; 0 = off), or 6 lane runs in a row answer nothing. Chunks never run into the
 * nightly's lock window; a chunk that stopped early (archive backoff) rests 15 min first.
 */
async function finalDrain(cfg) {
  const h = Number(process.env.SWEEP_DRAIN_H === undefined || process.env.SWEEP_DRAIN_H === '' ? 336 : process.env.SWEEP_DRAIN_H);
  if (!(h > 0)) return;
  const deadlineMs = Date.now() + h * 3600e3;
  let queueLeft = require('./lib/wayback-query-plan').listQueue().length;
  let idleStreak = 0;
  log(`final drain: ${queueLeft} prefix queries queued; up to ${h}h`);
  logForecast('final drain start', h);
  for (;;) {
    const next = W.finalDrainNext({ queueLeft, deadlineMs, now: Date.now(), idleStreak });
    if (next !== 'run' || STOPPING) { log(`final drain ${STOPPING ? 'stopped' : next}: ${queueLeft} left`); return; }
    const chunk = W.passGapLaneMin({ msLeft: deadlineMs - Date.now(), windowMin: W.roundBudgetMin(cfg.roundMin) });
    if (!chunk) { await sleep(15 * 60e3); continue; }
    const lane = await runLaneGap(chunk, 'final drain', 'normal');
    idleStreak = lane.cached > 0 ? 0 : idleStreak + 1;
    queueLeft = lane.left !== null && lane.left !== undefined ? lane.left : require('./lib/wayback-query-plan').listQueue().length;
    if (W.passGapShouldRest(lane)) await sleep(Math.max(0, Math.min(deadlineMs - Date.now(), 15 * 60e3)));
  }
}

/** One pass = rounds until a round attempts nothing (every due review of this pass searched). */
async function runPass(state, sp, cfg, pass) {
  const row = { pass, startedAt: new Date().toISOString(), endedAt: null, attempted: 0, rounds: [] };
  for (let round = 1; ; round++) {
    const d = W.stopDecision({ spent: state.spent, caps: state.caps, passesDone: 0, maxPasses: 1, failedPushes: state.failedPushes, failedRounds: state.failedRounds, limited: false });
    if (d.stop) { row.stopWhy = d.why; break; }
    await roundSlot(cfg);
    const release = await takeLock(`gap-url-find-sweep ${state.sweepId} pass ${pass} round ${round}`);
    if (!release) { row.stopWhy = 'run lock never free'; break; }
    // The lock wait may have run into the nightly's window: size the round now, under the lock.
    const budgetMin = W.roundBudgetMin(cfg.roundMin);
    if (!budgetMin) { release(); round--; continue; }
    let r;
    try { r = await runRound(state, sp, cfg, pass, round, budgetMin); } finally { release(); }
    row.rounds.push(r);
    row.attempted += r.attempted;
    publishLedger(`${state.sweepId} pass ${pass} round ${round}`);
    if (r.interrupted) { row.interrupted = r.interrupted; break; }
    if (r.failed) continue; // stopDecision ends the pass after MAX_FAILED_ROUNDS in a row
    if (r.attempted === 0 || cfg.limit) break; // nothing due is left in this pass (or one bounded round)
    // BRO-8866: the lane starves while drivers run (low priority); give it the gap between rounds, and the opening-window yield.
    if (openingWindowActive()) { log(`a show is in its opening window: yielding the run lock ${cfg.openingYieldMin} min`); if (cfg.openingYieldMin >= 2) await runLaneGap(cfg.openingYieldMin - 1, 'opening-window yield', 'low'); /* low: opening-night pollers keep the archive */ else await sleep(cfg.openingYieldMin * 60e3); }
    else await runLaneGap(Number(process.env.SWEEP_LANE_GAP_MIN || 10), 'between rounds');
  }
  row.endedAt = new Date().toISOString();
  return row;
}

function terminalReport({ ownerBatch }) {
  for (const extra of ownerBatch ? [[], ['--owner-batch']] : [[]]) {
    log(`gap-terminal.js ${extra.join(' ') || '(dry run)'}`);
    const r = spawnSync(process.execPath, [path.join(__dirname, 'gap-terminal.js'), ...extra], { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 30 * 60e3 });
    process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
    if (r.status !== 0) { log(`gap-terminal.js ${extra.join(' ')} exit ${r.status}`); return false; }
  }
  return true;
}

async function main() {
  require('./lib/load-env').loadEnv(ROOT);
  const cfg = W.config(process.env);
  const sp = statePath(cfg);
  if (flag('status')) {
    const st = W.loadState(sp);
    console.log(st ? JSON.stringify(st, null, 2) : `no checkpoint at ${sp}`);
    spawnSync(process.execPath, [path.join(__dirname, 'lib', 'recovery-run-lock.js'), 'status'], { stdio: 'inherit' });
    return 0;
  }
  if (flag('detach')) {
    const { spawnDetachedDispatch, stripFlag } = require('./lib/spawn-detached-dispatch');
    const r = spawnDetachedDispatch({ scriptPath: __filename, argv: stripFlag(argv, 'detach'), logFile: LOG_FILE, cwd: ROOT, label: 'gap-url-find-sweep' });
    console.log(`gap-url-find-sweep detached: pid ${r.pid}, log ${r.logFile}`);
    return 0;
  }
  const ks = L.killSwitchActive();
  if (ks.active) { log(`kill switch active (${ks.why}); nothing run`); return 3; }

  // One sweep at a time: two launches would each spend the same remaining allowance (ship-check).
  const { tryAcquireFileLock } = require('./lib/file-lock');
  const { holderAlive, processStartTime } = require('./lib/review-texts-lock');
  const sweepLock = `${sp}.lock`;
  const lockBody = `${process.pid} ${JSON.stringify({ pid: process.pid, procStart: processStartTime(process.pid), label: 'gap-url-find-sweep', acquiredAt: new Date().toISOString() })}\n`;
  const releaseSweep = tryAcquireFileLock(sweepLock, { body: () => lockBody, holderAlive: (c, m) => holderAlive(c, m) });
  if (!releaseSweep) { log(`another sweep holds ${sweepLock}; not running`); return 3; }
  process.once('exit', () => { try { releaseSweep(); } catch { /* gone */ } });
  // BRO-8898: --drain-only runs just the final Wayback prefix drain (under the sweep lock, so never beside a live sweep).
  if (flag('drain-only')) { await finalDrain(cfg); return 0; }

  let state = cfg.limit ? null : W.loadState(sp); // loaded under the sweep lock; a bounded run always starts fresh
  const capStop = (st) => W.isCapStop(st.stopWhy);
  if (state && state.done && !flag('reset') && !(capStop(state) && (cfg.caps.serp > state.caps.serp || cfg.caps.bd > state.caps.bd))) { log(`sweep ${state.sweepId} already finished (${state.stopWhy}); raise the cap that stopped it, or --reset starts a new one`); return 0; }
  if (state && flag('reset') && state.inFlight) { log('--reset refused: the checkpoint has a round in flight; resume it first'); return 1; }
  if (!state || flag('reset')) state = W.emptyState(`sweep-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${process.pid}`, cfg.caps);
  const booked = W.reconcileInFlight(state, readSummary);
  if (booked) log(`resumed after a crash: booked the interrupted round's spend serp ${booked.serp} bd ${booked.bd}`);
  state.caps = cfg.caps; // the owner raising SWEEP_SERP_MAX / SWEEP_BD_MAX continues a stopped sweep
  state.done = false; state.stopWhy = null;
  W.saveState(sp, state);
  log(`sweep ${state.sweepId}: N=${cfg.concurrency} caps serp ${cfg.caps.serp} bd ${cfg.caps.bd}; spent so far serp ${state.spent.serp} bd ${state.spent.bd}; ${state.passes.length} passes done${cfg.limit ? `; SWEEP_LIMIT=${cfg.limit}` : ''}; state ${sp}`);

  log(`effective config: SWEEP_PASS_GAP_H=${cfg.passGapBaseH}${flag('now') ? ' --now (first pass starts immediately)' : ''}`);
  let nowUsed = false;
  let d;
  for (;;) {
    d = W.stopDecision({ spent: state.spent, caps: state.caps, passesDone: state.passes.length, maxPasses: cfg.maxPasses, idlePasses: state.idlePasses || 0, failedPushes: state.failedPushes, failedRounds: state.failedRounds || 0, limited: !!cfg.limit });
    if (d.stop) { state.stopWhy = d.why; break; }
    const at = W.nextPassAt(state, cfg.passGapBaseH, { now: flag('now') && !nowUsed });
    nowUsed = true;
    if (at > Date.now()) {
      log(`next pass ${state.passes.length + 1} at ${new Date(at).toISOString()} (per-review backoff); the nightly runs normally meanwhile`);
      // BRO-8880: the pass gap (hours, per-review backoff) drains the Wayback prefix queue instead of sleeping (12-07: 4h idle
      // while 8688 prefix queries waited). Lane chunks stop before the nightly's lock window; an empty or failing lane falls back to sleep.
      while (Date.now() < at && !STOPPING) {
        const chunk = W.passGapLaneMin({ msLeft: at - Date.now(), windowMin: W.roundBudgetMin(cfg.roundMin), disabled: process.env.SWEEP_PASS_GAP_LANE === '0' });
        const lane = chunk > 0 ? await runLaneGap(chunk, 'pass gap') : null;
        // Rest 15 min when the lane had nothing to do, or stopped early (archive backoff, empty queue): never re-run it back to back.
        if (W.passGapShouldRest(lane)) await sleep(Math.max(0, Math.min(at - Date.now(), 15 * 60e3)));
      }
    }
    const pass = state.passes.length + 1;
    const row = await runPass(state, sp, cfg, pass);
    // An interrupted pass is not a pass: the next run redoes it (the ledger skips what it finished).
    if (row.interrupted) { state.interrupted = (state.interrupted || []).concat([row]); state.stopWhy = `interrupted (${STOPPING})`; W.saveState(sp, state); return 143; }
    if (row.stopWhy === 'run lock never free') { state.stopWhy = row.stopWhy; W.saveState(sp, state); return 3; }
    // A cap-cut pass is not a pass either: keep it out of passes (no backoff), and the loop's
    // stopDecision stops on the cap; raising the cap resumes the same pass.
    if (W.passOutcome(row) === 'cap') { state.interrupted = (state.interrupted || []).concat([row]); W.saveState(sp, state); continue; }
    state.passes.push(row);
    state.idlePasses = row.attempted === 0 && !row.rounds.some((r) => r.failed) ? (state.idlePasses || 0) + 1 : 0;
    W.saveState(sp, state);
    logForecast(`pass ${pass} end`);
  }
  // A sweep stopped by a failure stays resumable and never writes the owner's batch.
  state.done = !d.failure;
  W.saveState(sp, state);
  log(`sweep ${state.sweepId} stopped${d.failure ? ' ON A FAILURE' : ''}: ${state.stopWhy}; ${state.passes.length} passes, spent serp ${state.spent.serp} bd ${state.spent.bd}`);
  if (d.failure) return 1;
  await finalDrain(cfg);
  const t = terminalReport({ ownerBatch: !cfg.limit });
  return t ? 0 : 1;
}

main().then((c) => { process.exitCode = c; }).catch((e) => { console.error('FATAL:', e.stack || e.message); process.exitCode = 1; });
