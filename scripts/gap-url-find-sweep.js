#!/usr/bin/env node
/**
 * gap-url-find-sweep.js — BRO-8739: one-off full-backlog link search (URL_FIND)
 * over every historic open review, separate from the nightly.
 *
 * The nightly does ~50 link searches a night, so 2,685 historic reviews x 3
 * clean passes (gap-route-exhaustion K=3, what gap-terminal needs before it can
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
 * The run lock is held only DURING a pass (the nightly refuses while a pass runs,
 * runs normally between passes). Stops at the cap, after SWEEP_MAX_PASSES, or after
 * a pass that attempted nothing. Resumable: re-running picks up the checkpoint
 * (spend and passes carry over; the ledger itself decides which reviews are due).
 * At the end (full sweep only): gap-terminal.js dry run + --owner-batch.
 *
 * Env: SWEEP_CONCURRENCY (4)  SWEEP_SERP_MAX (3000 live SERP queries)  SWEEP_BD_MAX (300 Bright Data requests)
 *      SWEEP_LIMIT (0 = all)  SWEEP_MAX_PASSES (4)  SWEEP_PASS_GAP_H (12)  SWEEP_PASS_BUDGET_MIN (600 per shard)
 *      SWEEP_ACCEPT_MAX (400 accepted reviews, split across shards)  SWEEP_STATE_PATH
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
  if (!L.manualRunShouldPublish({ dryRun: false, ledgerPath: lp, env: { ...process.env, GAP_RECOVERY_RUN_LOCK_PARENT: '', GAP_RECOVERY_NO_PUBLISH: '' } })) return;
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

function runShard({ i, n, slice, cfg, pass, sweepTag }) {
  const summaryPath = path.join(STATE_DIR, `url-find-sweep-${sweepTag}-p${pass}-s${i}.json`);
  try { fs.unlinkSync(summaryPath); } catch { /* none */ }
  const env = { ...process.env, ...W.shardEnv({ slice, parentPid: process.pid, budgetMin: cfg.passBudgetMin, backoffBaseH: cfg.passGapBaseH, acceptMax: cfg.acceptMax, n }) };
  const args = W.shardArgs({ i, n, limit: cfg.limit, summaryPath });
  log(`shard ${i}/${n} start: serp<=${slice.serp} bd<=${slice.bd} ${args.join(' ')}`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'gap-recovery-driver.js'), ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    LIVE.add(child);
    const pipe = (s) => { let buf = ''; s.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); for (const l of lines) process.stdout.write(`  [s${i}] ${l}\n`); }); };
    pipe(child.stdout); pipe(child.stderr);
    const killer = setTimeout(() => { log(`shard ${i}: over its budget by 30 min, SIGTERM`); child.kill('SIGTERM'); }, (cfg.passBudgetMin + 30) * 60e3);
    child.on('exit', (code, sig) => {
      LIVE.delete(child);
      clearTimeout(killer);
      let summary = null; try { summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8')); } catch { /* killed before writing */ }
      resolve({ i, exit: code === null ? (sig ? 143 : 1) : code, summary, slice });
    });
  });
}

async function runPass(state, cfg, pass, sweepTag) {
  const startedAt = new Date().toISOString();
  const sinceMs = Date.parse(startedAt);
  const budgets = W.shardBudgets(state.caps, state.spent, cfg.concurrency);
  const spentBefore = { ...state.spent };
  const lp = L.ledgerPathDefault();
  let reported = 0;
  const poll = setInterval(() => {
    const p = W.progress(L.readRows(lp), sinceMs);
    if (Math.floor(p.items / 100) > Math.floor(reported / 100)) log(W.progressLine(p, { pass, spent: spentBefore }));
    reported = p.items;
  }, 60e3);
  const shards = await Promise.all(budgets.map((slice, i) => (slice.runnable ? runShard({ i, n: cfg.concurrency, slice, cfg, pass, sweepTag }) : Promise.resolve({ i, exit: 0, summary: null, slice, skipped: true }))));
  clearInterval(poll);
  let attempted = 0;
  for (const s of shards) {
    if (s.skipped) continue;
    const used = W.shardSpend(s.summary, s.slice);
    state.spent.serp += used.serp; state.spent.bd += used.bd;
    if (s.summary && (s.summary.pushFailed || s.summary.pushRetryFailed)) state.failedPushes++;
    attempted += s.summary ? (s.summary.attempted || 0) : 1; // no summary: work unknown, never read as idle
  }
  // A SIGTERM'd driver writes attempted=0 whatever it did: the ledger is the truth for "did this pass work".
  attempted = Math.max(attempted, W.progress(L.readRows(lp), sinceMs).items);
  // Lanes skip pending-push retry: land whatever a shard accepted but could not push.
  if (!STOPPING) {
    const rp = spawnSync(process.execPath, [path.join(__dirname, 'gap-recovery-driver.js'), '--retry-pending'], { cwd: ROOT, env: { ...process.env, GAP_RECOVERY_RUN_LOCK_PARENT: String(process.pid), GAP_RECOVERY_NO_PUBLISH: '1' }, stdio: 'inherit', timeout: 30 * 60e3 });
    if (rp.status !== 0) log(`retry-pending exit ${rp.status}`);
  }
  const p = W.progress(L.readRows(lp), sinceMs);
  const row = {
    pass, startedAt, endedAt: new Date().toISOString(), attempted, interrupted: STOPPING || null,
    progress: p, spentTotal: { ...state.spent },
    shards: shards.map((s) => ({ i: s.i, exit: s.exit, skipped: !!s.skipped, slice: s.slice, attempted: s.summary ? s.summary.attempted : null, accepted: s.summary ? s.summary.accepted : null, landed: s.summary ? s.summary.landed : null, spend: s.summary ? s.summary.spend : null, error: s.summary ? s.summary.error || null : 'no summary' })),
  };
  log(`pass ${pass} measured spend: serp ${state.spent.serp} bd ${state.spent.bd} (sweep total)`);
  log(`pass ${pass} done: ${JSON.stringify({ attempted, spent: state.spent, dupConcurrent: p.dupConcurrent, shards: row.shards.map((s) => `${s.i}:exit${s.exit}/att${s.attempted}`) })}`);
  return row;
}

function terminalReport({ ownerBatch }) {
  for (const extra of ownerBatch ? [[], ['--owner-batch']] : [[]]) {
    log(`gap-terminal.js ${extra.join(' ') || '(dry run)'}`);
    const r = spawnSync(process.execPath, [path.join(__dirname, 'gap-terminal.js'), ...extra], { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 30 * 60e3 });
    process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
  }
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

  let state = cfg.limit ? null : W.loadState(sp); // a bounded run always starts fresh
  if (state && state.done && !flag('reset')) { log(`sweep ${state.sweepId} already finished (${state.stopWhy}); --reset starts a new one`); return 0; }
  if (!state || flag('reset')) state = W.emptyState(`sweep-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${process.pid}`, cfg.caps);
  state.caps = cfg.caps; // the owner raising SWEEP_SERP_MAX / SWEEP_BD_MAX continues a stopped sweep
  state.done = false; state.stopWhy = null;
  W.saveState(sp, state);
  log(`sweep ${state.sweepId}: N=${cfg.concurrency} caps serp ${cfg.caps.serp} bd ${cfg.caps.bd}; spent so far serp ${state.spent.serp} bd ${state.spent.bd}; ${state.passes.length} passes done${cfg.limit ? `; SWEEP_LIMIT=${cfg.limit}` : ''}; state ${sp}`);

  for (;;) {
    const last = state.passes[state.passes.length - 1];
    const d = W.stopDecision({ spent: state.spent, caps: state.caps, passesDone: state.passes.length, maxPasses: cfg.maxPasses, lastPassAttempted: last ? last.attempted : null, failedPushes: state.failedPushes, limited: !!cfg.limit });
    if (d.stop) { state.stopWhy = d.why; break; }
    const at = W.nextPassAt(state, cfg.passGapBaseH);
    if (at > Date.now()) {
      log(`next pass ${state.passes.length + 1} at ${new Date(at).toISOString()} (per-review backoff); the nightly runs normally meanwhile`);
      while (Date.now() < at) await sleep(Math.min(at - Date.now(), 15 * 60e3));
    }
    const pass = state.passes.length + 1;
    const release = await takeLock(`gap-url-find-sweep ${state.sweepId} pass ${pass}`);
    if (!release) { state.stopWhy = 'run lock never free'; W.saveState(sp, state); return 3; }
    let row;
    try { row = await runPass(state, cfg, pass, state.sweepId); } finally { release(); }
    // An interrupted pass is not a pass: the next run redoes it (the ledger skips what it finished).
    if (row.interrupted) { state.interrupted = (state.interrupted || []).concat([row]); state.stopWhy = `interrupted (${STOPPING})`; W.saveState(sp, state); publishLedger(`${state.sweepId} pass ${pass} (interrupted)`); return 143; }
    state.passes.push(row);
    W.saveState(sp, state);
    publishLedger(`${state.sweepId} pass ${pass}`);
  }
  state.done = true;
  W.saveState(sp, state);
  log(`sweep ${state.sweepId} stopped: ${state.stopWhy}; ${state.passes.length} passes, spent serp ${state.spent.serp} bd ${state.spent.bd}`);
  terminalReport({ ownerBatch: !cfg.limit });
  return state.failedPushes >= W.MAX_FAILED_PUSHES ? 1 : 0;
}

main().then((c) => { process.exitCode = c; }).catch((e) => { console.error('FATAL:', e.stack || e.message); process.exitCode = 1; });
