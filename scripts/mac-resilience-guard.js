#!/usr/bin/env node
'use strict';
/**
 * mac-resilience-guard.js — BRO-8530. Runs every 2 min from launchd
 * (scripts/launchd/com.broadwayscore.mac-resilience-guard.plist), outside cmux.
 *
 * Each tick:
 *   1. Re-asserts gc.auto=0 / maintenance.auto=false on the Mac's big repos.
 *   2. Kills git repack storms (auto gc trees always; >1 concurrent repack tree).
 *   3. If the Mac rebooted since the last tick, kickstarts the daily
 *      launchd jobs that missed their slot (catch-up).
 *   4. 03:00-05:59: one detached, niced, memory-capped `git gc` pass over the
 *      repos, and removes tmp_* pack garbage left by interrupted repacks.
 *      A repo whose gc fails two nights in a row files one Linear card (BRO-10266).
 * Decisions live in scripts/lib/mac-resilience.js (pure, tested).
 *
 * Usage: node scripts/mac-resilience-guard.js [--dry-run] [--gc-now]
 *        node scripts/mac-resilience-guard.js --gc-worker   (internal: the detached gc pass)
 *        node scripts/mac-resilience-guard.js --gc-health   (read-only: exit 1 while a repo's gc is on a failing streak)
 * Off switch: touch ~/.claude/state/mac-resilience-off
 * State: ~/Library/Application Support/broadwayscore/mac-resilience-state.json
 *        (not /tmp: /tmp is wiped by the very reboot we need to detect)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
// --help prints the header and exits before anything is read, killed or kicked.
require('./lib/cli-help').exitOnHelp(module);
const lib = require('./lib/mac-resilience.js');
const { tryAcquireFileLock } = require('./lib/file-lock.js');

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, 'Library', 'Application Support', 'broadwayscore');
const STATE_FILE = path.join(STATE_DIR, 'mac-resilience-state.json');
// A test run on other repos never writes the real record.
const GC_HEALTH_FILE = path.join(STATE_DIR, `mac-resilience-gc-health${process.env.MAC_RESILIENCE_REPOS ? '-test' : ''}.json`);
const GC_LOCK = path.join(STATE_DIR, 'mac-resilience-gc.pid');
const OFF_SWITCH = path.join(HOME, '.claude', 'state', 'mac-resilience-off');
// MAC_RESILIENCE_REPOS (colon-separated) overrides the list, for testing on a small repo.
const REPOS = process.env.MAC_RESILIENCE_REPOS ? process.env.MAC_RESILIENCE_REPOS.split(':') : [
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
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') log(`state file unreadable (${e.message}); starting fresh, no catch-up this tick`);
    return {};
  }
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
/** Live pid that is still our gc worker (guards against pid reuse). */
function isGcWorkerPid(pid) {
  if (!pid || !pidAlive(pid)) return false;
  const args = spawnSync('/bin/ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '';
  return args.includes('mac-resilience-guard.js --gc-worker');
}
function ourGcPid() {
  try {
    const pid = parseInt(fs.readFileSync(GC_LOCK, 'utf8'), 10);
    return isGcWorkerPid(pid) ? pid : null;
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

function bootTimeMs() {
  // "{ sec = 1795905534, usec = 23532 } Sat Nov 28 17:38:54 2026"
  const out = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' }).stdout || '';
  const m = out.match(/sec = (\d+)/);
  return m ? +m[1] * 1000 : NaN;
}

function calendarFor(label) {
  const p = path.join(HOME, 'Library', 'LaunchAgents', `${label}.plist`);
  const r = spawnSync('/usr/bin/plutil', ['-extract', 'StartCalendarInterval', 'json', '-o', '-', p], { encoding: 'utf8' });
  if (r.status !== 0) return [];
  try { const v = JSON.parse(r.stdout); return Array.isArray(v) ? v : [v]; } catch { return []; }
}

const CATCH_UP_COOLDOWN_MS = 6 * 3600 * 1000;

function catchUp(state, nowMs) {
  const det = lib.detectDowntime({ prevAliveMs: state.lastAliveMs, nowMs, bootMs: bootTimeMs() });
  if (!det.down) {
    if (det.gapMs >= 10 * 60 * 1000) log(`gap ${(det.gapMs / 3600000).toFixed(1)}h but ${det.reason}; no catch-up (launchd re-runs missed jobs after sleep)`);
    return null;
  }
  if (state.lastCatchUpMs && nowMs - state.lastCatchUpMs < CATCH_UP_COOLDOWN_MS) {
    log('downtime detected but a catch-up ran within 6h; skipping');
    return null;
  }
  const list = spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8' }).stdout || '';
  const loaded = list.split('\n').map((l) => l.split('\t')[2]).filter(Boolean);
  const schedules = Object.fromEntries(lib.CATCH_UP_JOBS.map((j) => [j.label, calendarFor(j.label)]));
  const labels = lib.catchUpPlan({ loadedLabels: loaded, schedules, downFromMs: state.lastAliveMs, nowMs });
  const skipped = lib.CATCH_UP_JOBS.map((j) => j.label).filter((l) => !labels.includes(l));
  log(`downtime: ${(det.gapMs / 3600000).toFixed(1)}h gap (rebooted); catching up ${labels.length} job(s): ${labels.join(', ') || '-'}; not due/unloaded: ${skipped.join(', ') || '-'}`);
  // Stamp BEFORE spawning: if a later write failed, every 2-min tick would
  // otherwise re-fire the whole catch-up (review finding, BRO-8530).
  writeState({ ...state, lastAliveMs: nowMs, lastAliveAt: new Date(nowMs).toISOString(), lastCatchUpMs: nowMs });
  if (!DRY && labels.length) {
    // Staggered 90s apart in a detached session (setsid via detached:true, so
    // launchd's process-group cleanup at guard exit does not reach it) so the
    // jobs never start together: a load spike is what froze the Mac.
    // Each kickstart's result is logged; the off switch stops the queue.
    const uid = String(process.getuid());
    const script = 'for l in "$@"; do [ -e "$OFF_" ] && { echo "catch-up: off switch, stopping"; exit 0; }; '
      + 'if /bin/launchctl kickstart "gui/$UID_/$l"; then echo "catch-up: kicked $l"; else echo "catch-up: FAILED to kick $l (exit $?)"; fi; sleep 90; done';
    const out = fs.openSync(path.join(HOME, 'Library', 'Logs', 'mac-resilience-guard.log'), 'a');
    spawn('/bin/bash', ['-c', script, 'catchup', ...labels], { detached: true, stdio: ['ignore', out, out], env: { ...process.env, UID_: uid, OFF_: OFF_SWITCH } }).unref();
  }
  return { gapMs: det.gapMs, labels, at: new Date(nowMs).toISOString() };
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
        // A stalled fetch/index-pack may still own it: skip anything held open.
        // lsof exits 0 when some process has the file open.
        // Delete only on a clean "nobody has it open" (exit 1, no output, no
        // error); an lsof error or timeout keeps the file.
        const lo = spawnSync('/usr/sbin/lsof', ['-t', '--', p], { encoding: 'utf8', timeout: 10000 });
        if (lo.status !== 1 || (lo.stdout || '').trim() || (lo.stderr || '').trim()) continue;
        if (!DRY) fs.unlinkSync(p);
        removed++;
      } catch { /* raced */ }
    }
  };
  walk(objDir, 0);
  return removed;
}

/** BRO-8617: stale empty unheld *.lock files (reflog, worktree index) make gc fail "failed to run reflog". */
function removeStaleGitLocks(repo, nowMs) {
  const r = git(repo, ['rev-parse', '--git-common-dir']);
  if (r.status !== 0) return 0;
  const gitDir = path.resolve(repo, r.stdout.trim());
  const cands = [];
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 8 && !e.isSymbolicLink()) { walk(p, depth + 1); continue; }
      if (!e.isFile() || !e.name.endsWith('.lock')) continue;
      try { const st = fs.statSync(p); cands.push({ path: p, size: st.size, mtimeMs: st.mtimeMs }); } catch { /* raced */ }
    }
  };
  walk(path.join(gitDir, 'logs'), 0);
  let wts = [];
  try { wts = fs.readdirSync(path.join(gitDir, 'worktrees'), { withFileTypes: true }); } catch { /* none */ }
  for (const w of wts) if (w.isDirectory()) walk(path.join(gitDir, 'worktrees', w.name), 0);
  let removed = 0;
  for (const c of lib.planStaleLockRemovals(cands, nowMs)) {
    try {
      const lo = spawnSync('/usr/sbin/lsof', ['-t', '--', c.path], { encoding: 'utf8', timeout: 10000 });
      if (lo.status !== 1 || (lo.stdout || '').trim() || (lo.stderr || '').trim()) continue;
      if (!DRY) fs.unlinkSync(c.path);
      log(`gc ${repo}: ${DRY ? 'would remove' : 'removed'} stale lock ${c.path}`);
      removed++;
    } catch { /* raced */ }
  }
  return removed;
}

/** Machine-wide gc lock via the shared try-lock (stale claim in place, never unlink-then-wx). Returns release or null. */
function acquireGcLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  return tryAcquireFileLock(GC_LOCK, { holderAlive: (contents) => isGcWorkerPid(parseInt(String(contents), 10)) });
}

const GC_MEM_CAP_BYTES = (+process.env.MAC_RESILIENCE_GC_CAP_MB || 6144) * 1024 ** 2; // env override for testing
const GC_TIMEOUT_MS = 2 * 3600 * 1000;

/** Run one niced gc; SIGTERM its whole tree on 2 consecutive samples over the memory cap, the timeout, or the off switch. */
function runCappedGc(repo) {
  const { sampleProcessTable, treeRssBytes, treeOf, killTree } = require('./lib/job-memory-cap.js');
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn('/usr/bin/nice', ['-n', '15', GIT, ...lib.gcArgs(repo)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let strikes = 0;
    let why = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const stop = (reason) => {
      if (why) return;
      why = reason;
      log(`gc ${repo}: stopping (${reason})`);
      const rows = sampleProcessTable();
      const pids = rows ? treeOf(child.pid, rows).map((r) => r.pid) : [];
      // SIGTERM the tree, SIGKILL survivors after the grace period.
      killTree(pids.length ? pids : [child.pid]).catch(() => {});
    };
    const timer = setInterval(() => {
      if (fs.existsSync(OFF_SWITCH)) return stop('off switch');
      if (Date.now() - t0 > GC_TIMEOUT_MS) return stop('timeout');
      const rows = sampleProcessTable();
      if (!rows) return; // fail open: never kill on no data
      const bytes = treeRssBytes(child.pid, rows);
      strikes = bytes > GC_MEM_CAP_BYTES ? strikes + 1 : 0;
      if (strikes >= 2) stop(`memory ${(bytes / 1024 ** 3).toFixed(2)} GB > ${(GC_MEM_CAP_BYTES / 1024 ** 3).toFixed(2)} GB cap`);
    }, 30000);
    child.on('exit', (code, signal) => {
      clearInterval(timer);
      log(`gc ${repo}: exit=${code} signal=${signal || ''} ${((Date.now() - t0) / 1000).toFixed(0)}s${why ? ` stopped: ${why}` : ''} ${stderr.trim().slice(0, 300)}`);
      resolve({ ok: why === 'off switch' ? null : code === 0, why: (why || stderr.trim() || `exit=${code} signal=${signal || ''}`).slice(0, 300) });
    });
  });
}

/** null = never written; throws when unreadable, so --gc-health cannot pass on a broken file. */
function readGcHealth() {
  try { return JSON.parse(fs.readFileSync(GC_HEALTH_FILE, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function writeGcHealth(health) {
  const tmp = `${GC_HEALTH_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(health, null, 2)}\n`);
  fs.renameSync(tmp, GC_HEALTH_FILE);
}

/** One card per failing streak; a failed filing is tried again after the next failed night. */
function reportGcFailures(health) {
  const failing = lib.gcFailing(health, REPOS);
  if (!failing.some(([, h]) => !h.filedAt)) return;
  const r = spawnSync(process.execPath, [path.join(__dirname, 'linear-brain.js'), ...lib.gcCardArgs(failing)],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 120000 });
  const id = /BRO-\d+/.exec(r.stdout || '');
  if (r.status !== 0) { log(`gc card not filed: ${(r.stderr || String(r.error || '')).trim().slice(-300)}`); return; }
  for (const [, h] of failing) h.filedAt = new Date().toISOString();
  writeGcHealth(health);
  log(`gc card filed: ${id ? id[0] : '(no id in output)'}`);
}

async function gcWorker() {
  const release = acquireGcLock();
  if (!release) { log('gc worker: another worker holds the lock; exiting'); return; }
  try {
    let health = {};
    try { health = readGcHealth() || {}; } catch (e) { log(`gc health unreadable (${e.message}); starting fresh`); }
    for (const repo of REPOS) {
      if (fs.existsSync(OFF_SWITCH)) { log('gc worker: off switch; stopping'); break; }
      if (!fs.existsSync(repo)) continue;
      const removed = removeTmpGarbage(repo, Date.now());
      if (removed) log(`gc ${repo}: removed ${removed} stale tmp file(s)`);
      const locks = removeStaleGitLocks(repo, Date.now());
      if (locks) log(`gc ${repo}: swept ${locks} stale git lock file(s)`);
      const prev = health[repo];
      const nowMs = Date.now();
      // Failed until proven good, so a reboot or a killed worker still counts.
      writeGcHealth({ ...health, [repo]: lib.nextGcHealth(prev, { ok: false, why: 'the pass never finished', nowMs }) });
      health[repo] = lib.nextGcHealth(prev, { ...(await runCappedGc(repo)), nowMs });
      writeGcHealth(health);
    }
    if (!process.env.MAC_RESILIENCE_REPOS) reportGcFailures(health); // never from a test run
  } finally {
    release(); // removes the lock only while it still holds our body
  }
}

function main() {
  if (argv.includes('--gc-health')) {
    const health = readGcHealth();
    if (!health) { console.log('no nightly gc recorded yet'); process.exitCode = 1; return; }
    const failing = lib.gcFailing(health, REPOS);
    for (const [repo, h] of failing) console.log(`${repo}: ${h.failures} failed nights since ${h.since} (${h.why})`);
    if (!failing.length) console.log('nightly gc: no repo on a failing streak');
    process.exitCode = failing.length ? 1 : 0;
    return;
  }
  if (argv.includes('--gc-worker')) {
    if (fs.existsSync(OFF_SWITCH)) { log('gc worker: off switch present; exiting'); return; }
    return gcWorker();
  }
  if (fs.existsSync(OFF_SWITCH)) {
    // Keep the alive stamp fresh so removing the switch later is not read as downtime.
    const s = readState();
    writeState({ ...s, lastAliveMs: Date.now(), lastAliveAt: new Date().toISOString() });
    log(`off switch present (${OFF_SWITCH}); skipping`);
    return;
  }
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
    ...(caught ? { lastCatchUp: caught, lastCatchUpMs: nowMs } : {}),
    ...(storm.kill.length ? { lastStormKill: { at: new Date(nowMs).toISOString(), pids: storm.kill.length, reasons: storm.reasons } } : {}),
    ...(gcStarted ? { lastGcStartMs: nowMs, lastGcStartAt: new Date(nowMs).toISOString() } : {}),
  });
  if (DRY) log(`dry-run: storm.kill=${storm.kill.length} repackish=${storm.repackCount} catchUp=${caught ? caught.labels.length : 0} gc=${gcStarted}`);
}

main();
