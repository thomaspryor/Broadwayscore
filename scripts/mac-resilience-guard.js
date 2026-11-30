#!/usr/bin/env node
'use strict';
/**
 * mac-resilience-guard.js — BRO-8530. Runs every 2 min from launchd
 * (scripts/launchd/com.broadwayscore.mac-resilience-guard.plist), outside cmux.
 *
 * Each tick:
 *   1. Re-asserts gc.auto=0 / maintenance.auto=false on the Mac's big repos.
 *   2. Kills git repack storms (auto gc trees always; >1 concurrent repack tree).
 *   3. If the Mac was down >=3h since the last tick, kickstarts the daily
 *      launchd jobs that missed their slot (catch-up).
 *   4. 03:00-05:59: one detached, niced, memory-capped `git gc` pass over the
 *      repos, and removes tmp_* pack garbage left by interrupted repacks.
 * Decisions live in scripts/lib/mac-resilience.js (pure, tested).
 *
 * Usage: node scripts/mac-resilience-guard.js [--dry-run] [--gc-now]
 *        node scripts/mac-resilience-guard.js --gc-worker   (internal: the detached gc pass)
 * Off switch: touch ~/.claude/state/mac-resilience-off
 * State: ~/Library/Application Support/broadwayscore/mac-resilience-state.json
 *        (not /tmp: /tmp is wiped by the very reboot we need to detect)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const lib = require('./lib/mac-resilience.js');

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, 'Library', 'Application Support', 'broadwayscore');
const STATE_FILE = path.join(STATE_DIR, 'mac-resilience-state.json');
const GC_LOCK = path.join(STATE_DIR, 'mac-resilience-gc.pid');
const OFF_SWITCH = path.join(HOME, '.claude', 'state', 'mac-resilience-off');
const REPOS = [
  path.join(HOME, 'Broadwayscore'),
  path.join(HOME, 'Broadwayscore', 'data', 'review-texts'),
  path.join(HOME, 'broadway-scorecard-data'),
  path.join(HOME, 'BroadwayScorecard-app'),
];
const GIT = fs.existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git';
const TMP_GARBAGE_MIN_AGE_MS = 6 * 3600 * 1000;

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const log = (...a) => console.log(`[mac-resilience ${new Date().toISOString()}]`, ...a);

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function writeState(s) {
  if (DRY) return;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n');
  fs.renameSync(tmp, STATE_FILE);
}
function git(repo, args) {
  return spawnSync(GIT, ['-C', repo, ...args], { encoding: 'utf8', timeout: 30000 });
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function ourGcPid() {
  try {
    const pid = parseInt(fs.readFileSync(GC_LOCK, 'utf8'), 10);
    return pid && pidAlive(pid) ? pid : null;
  } catch { return null; }
}

function assertConfig() {
  for (const repo of REPOS) {
    if (!fs.existsSync(repo)) continue;
    for (const [k, v] of [['gc.auto', '0'], ['maintenance.auto', 'false']]) {
      const cur = git(repo, ['config', '--local', '--get', k]).stdout.trim();
      if (cur !== v) {
        log(`config ${repo}: ${k}=${cur || '(unset)'} -> ${v}`);
        if (!DRY) git(repo, ['config', '--local', k, v]);
      }
    }
  }
}

function reapStorm() {
  const ps = spawnSync('/bin/ps', ['-Ao', 'pid=,ppid=,etime=,args='], { encoding: 'utf8' });
  const procs = lib.parsePs(ps.stdout);
  // Our own controlled gc pass: its git children are protected as a tree.
  const gcPid = ourGcPid();
  const protectPids = gcPid ? procs.filter((p) => p.ppid === gcPid).map((p) => p.pid) : [];
  const plan = lib.planRepackKills(procs, { maxConcurrent: 1, protectPids });
  if (plan.kill.length) {
    log(`storm: killing ${plan.kill.length} pid(s): ${plan.reasons.join('; ')}`);
    if (!DRY) for (const pid of plan.kill) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  }
  return { ...plan, procs };
}

function catchUp(state, nowMs) {
  const { down, gapMs } = lib.detectDowntime({ prevAliveMs: state.lastAliveMs, nowMs });
  if (!down) return null;
  const list = spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8' }).stdout || '';
  const loaded = list.split('\n').map((l) => l.split('\t')[2]).filter(Boolean);
  const labels = lib.catchUpPlan({ loadedLabels: loaded, nowMs });
  log(`downtime: ${(gapMs / 3600000).toFixed(1)}h gap; catching up ${labels.length} job(s)`);
  if (!DRY) {
    // Staggered in a detached child so 11 heavy jobs don't all start at once
    // (the exact load spike that froze the Mac) and this tick stays short.
    const uid = process.getuid();
    const script = labels.map((l) => `/bin/launchctl kickstart gui/${uid}/${l}; sleep 90`).join('; ');
    if (script) spawn('/bin/bash', ['-c', script], { detached: true, stdio: 'ignore' }).unref();
  }
  return { gapMs, labels, at: new Date(nowMs).toISOString() };
}

function removeTmpGarbage(repo, nowMs) {
  const r = git(repo, ['rev-parse', '--git-common-dir']);
  if (r.status !== 0) return 0;
  const objDir = path.resolve(repo, r.stdout.trim(), 'objects');
  let removed = 0;
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 1) { walk(p, depth + 1); continue; }
      if (!e.isFile() || !/^(tmp_|\.tmp-)/.test(e.name)) continue;
      try {
        if (nowMs - fs.statSync(p).mtimeMs < TMP_GARBAGE_MIN_AGE_MS) continue;
        if (!DRY) fs.unlinkSync(p);
        removed++;
      } catch { /* raced */ }
    }
  };
  walk(objDir, 0);
  return removed;
}

function gcWorker() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(GC_LOCK, String(process.pid));
  try {
    for (const repo of REPOS) {
      if (!fs.existsSync(repo)) continue;
      const t0 = Date.now();
      const removed = removeTmpGarbage(repo, Date.now());
      const r = spawnSync('/usr/bin/nice', ['-n', '15', GIT, '-C', repo,
        '-c', 'gc.auto=0', '-c', 'pack.threads=2', '-c', 'pack.windowMemory=512m',
        '-c', 'pack.deltaCacheSize=128m', 'gc', '--quiet'], { encoding: 'utf8', timeout: 2 * 3600 * 1000 });
      log(`gc ${repo}: exit=${r.status} signal=${r.signal || ''} ${((Date.now() - t0) / 1000).toFixed(0)}s, removed ${removed} tmp file(s) ${(r.stderr || '').trim().slice(0, 300)}`);
    }
  } finally {
    try { fs.unlinkSync(GC_LOCK); } catch { /* ok */ }
  }
}

function main() {
  if (argv.includes('--gc-worker')) return gcWorker();
  if (fs.existsSync(OFF_SWITCH)) { log(`off switch present (${OFF_SWITCH}); skipping`); return; }
  const nowMs = Date.now();
  const state = readState();

  assertConfig();
  const storm = reapStorm();
  const caught = catchUp(state, nowMs);

  const localHour = new Date(nowMs).getHours();
  const gcRunning = ourGcPid();
  const wantGc = argv.includes('--gc-now') || lib.gcDue({ lastGcMs: state.lastGcStartMs, nowMs, localHour });
  let gcStarted = false;
  if (wantGc && !gcRunning && storm.repackCount === 0) {
    log('starting nightly controlled gc pass');
    if (!DRY) {
      const out = fs.openSync(path.join(HOME, 'Library', 'Logs', 'mac-resilience-gc.log'), 'a');
      spawn(process.execPath, [__filename, '--gc-worker'], { detached: true, stdio: ['ignore', out, out] }).unref();
    }
    gcStarted = true;
  }

  writeState({
    ...state,
    lastAliveMs: nowMs,
    lastAliveAt: new Date(nowMs).toISOString(),
    ...(caught ? { lastCatchUp: caught } : {}),
    ...(storm.kill.length ? { lastStormKill: { at: new Date(nowMs).toISOString(), pids: storm.kill.length, reasons: storm.reasons } } : {}),
    ...(gcStarted ? { lastGcStartMs: nowMs, lastGcStartAt: new Date(nowMs).toISOString() } : {}),
  });
  if (DRY) log(`dry-run: storm.kill=${storm.kill.length} repackish=${storm.repackCount} catchUp=${caught ? caught.labels.length : 0} gc=${gcStarted}`);
}

main();
