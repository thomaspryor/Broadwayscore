'use strict';
/**
 * mac-resilience.js — pure decision functions for scripts/mac-resilience-guard.js (BRO-8530).
 *
 * Why this exists: on 2026-11-28 the Mac Studio froze (watchdog panic) because
 * dozens of parallel sessions each fired `git maintenance run --auto --detach`
 * on the same 17 GB repo. JetsamEvent-2026-11-28-170213 shows 98 git processes
 * holding 45.7 GB on a 36 GB machine. Every crash left multi-GB tmp_pack garbage,
 * so the next git command re-triggered the storm (it restarted within a minute
 * of the owner logging back in). The Mac then sat at the FileVault screen for
 * 27h and every daily launchd job silently missed its slot.
 *
 * The guard's three jobs, each a pure function here so they are testable:
 *   1. planRepackKills: kill every auto-triggered gc/maintenance tree, and all
 *      but the oldest of any other concurrent repack trees.
 *   2. detectDowntime + catchUpPlan: after a real reboot, kickstart the daily
 *      jobs whose calendar slot fell inside the downtime.
 *   3. gcDue: one controlled, niced, memory-capped gc per night instead.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOUR = 3600 * 1000;

// Daily/weekly launchd jobs that are safe to run late (idempotent, no
// time-of-day side effect). A job is only kicked when one of its own
// StartCalendarInterval slots fell inside the downtime (read from its plist).
// Deliberately excluded: morning-digest (sent by the GitHub Action since
// BRO-6764), backfill-gather (retired BRO-4146, unloads itself),
// feedback-overnight (heavy simulator/visual-gate run meant for 02:15 only),
// worktree-gc (its StartInterval 3600 already self-heals), wsj-cookie-refresh
// (needs a browser), claude-token-soak (one-off).
const CATCH_UP_JOBS = [
  { label: 'com.broadwayscore.gap-recovery-nightly' },
  { label: 'com.broadwayscore.predispatch-queue-audit' },
  { label: 'com.broadwayscore.digest-autofix' },
  { label: 'com.broadwayscore.infra-gate-registration' },
  { label: 'com.broadwayscore.hook-liveness' },
  { label: 'com.broadwayscore.worktree-gc-freshness' },
  { label: 'com.broadwayscore.claude-auth-health' },
  // (claude-token-health is NOT listed: it has RunAtLoad, so it already runs at login.)
  // Weekly pre-send newsletter review: pointless once the newsletter is out,
  // and each run is an Opus session. Its own lock also skips a same-day rerun.
  { label: 'com.broadwayscore.newsletter-sunday-review', maxLateHours: 24 },
];

/** Parse macOS `ps -o etime` ([[dd-]hh:]mm:ss) to seconds. */
function parseEtime(s) {
  const m = String(s).trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return 0;
  const [, d, h, mi, se] = m;
  return (+(d || 0)) * 86400 + (+(h || 0)) * 3600 + (+mi) * 60 + (+se);
}

/** Parse `ps -Ao pid=,ppid=,etime=,args=` output. */
function parsePs(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (m) out.push({ pid: +m[1], ppid: +m[2], etimeSec: parseEtime(m[3]), args: m[4] });
  }
  return out;
}

// Anchored to argv0, so a shell wrapper, grep or prompt that merely mentions
// "/usr/bin/git gc" is never treated as a repack (review finding, BRO-8530).
// Global options (-c k=v, -C dir, --no-pager, --git-dir=x) are skipped.
const GIT_BIN = String.raw`^(?:\S*/)?git(?:\s+(?:-[cC]\s+\S+|--[\w-]+(?:=\S+)?))*\s+`;
const AUTO_ROOT = new RegExp(GIT_BIN + String.raw`(?:maintenance\s+run\b.*--auto\b|gc\b.*--auto\b)`);
const REPACK_ROOT = new RegExp(GIT_BIN + String.raw`(?:gc|repack|maintenance\s+run)\b`);
// Repack-spawned pack-objects writes into objects/pack/.tmp-*; fetch/push
// pack-objects use --stdout and are never touched.
const REPACK_PACK_OBJECTS = /^(?:\S*\/)?git\s+pack-objects\b.*\bobjects\/pack\/\.tmp-/;

function isRepackish(args) {
  return AUTO_ROOT.test(args) || REPACK_ROOT.test(args) || REPACK_PACK_OBJECTS.test(args);
}

/**
 * Decide which pids to kill. A "root" is a repack-ish process whose parent is
 * not repack-ish (detached maintenance is reparented to launchd, pid 1).
 * Auto roots are always killed (gc.auto is meant to be 0 on this Mac). Of the
 * remaining roots, the oldest survives and the rest are killed, across all
 * repos: a manual `git gc` running alongside another repack is killed too;
 * that is the price of never having two multi-GB repacks at once. Killing a
 * root includes its whole descendant tree.
 * @param {{pid:number,ppid:number,etimeSec:number,args:string}[]} procs
 * @param {{maxConcurrent?:number, protectPids?:number[]}} [opts]
 */
function planRepackKills(procs, opts = {}) {
  const maxConcurrent = opts.maxConcurrent ?? 1;
  const protect = new Set(opts.protectPids || []);
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const children = new Map();
  for (const p of procs) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p);
  }
  const repackish = procs.filter((p) => isRepackish(p.args));
  const roots = repackish.filter((p) => {
    const parent = byPid.get(p.ppid);
    return !(parent && isRepackish(parent.args));
  });

  const tree = (root) => {
    const acc = [];
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      acc.push(n.pid);
      for (const c of children.get(n.pid) || []) stack.push(c);
    }
    return acc;
  };

  const kill = new Set();
  const reasons = [];
  const survivors = [];
  for (const r of roots) {
    if (protect.has(r.pid)) { survivors.push(r); continue; }
    if (AUTO_ROOT.test(r.args)) {
      tree(r).forEach((pid) => kill.add(pid));
      reasons.push(`auto gc/maintenance pid ${r.pid}`);
    } else {
      survivors.push(r);
    }
  }
  // Protected roots (our own controlled gc) count against the cap first, then oldest.
  survivors.sort((a, b) => (protect.has(b.pid) - protect.has(a.pid)) || (b.etimeSec - a.etimeSec));
  for (const r of survivors.slice(maxConcurrent)) {
    if (protect.has(r.pid)) continue;
    tree(r).forEach((pid) => kill.add(pid));
    reasons.push(`excess concurrent repack pid ${r.pid}`);
  }
  return { kill: [...kill].sort((a, b) => a - b), reasons, repackCount: repackish.length };
}

/**
 * Was the Mac really down (crashed/rebooted) since the last tick? Needs BOTH a
 * >=10 min gap in the guard's own stamp AND a boot after that stamp. Plain sleep is
 * excluded on purpose: launchd already runs a missed calendar job on wake, so
 * catching up after sleep would double-run it (review finding, BRO-8530).
 * A missing stamp (first run after install) is never a gap.
 */
function detectDowntime({ prevAliveMs, nowMs, bootMs, thresholdMs = 10 * 60 * 1000 }) {
  if (!Number.isFinite(prevAliveMs) || prevAliveMs <= 0) return { down: false, gapMs: 0, reason: 'no stamp' };
  const gapMs = nowMs - prevAliveMs;
  if (gapMs < thresholdMs) return { down: false, gapMs, reason: 'short gap' };
  if (!Number.isFinite(bootMs)) return { down: false, gapMs, reason: 'boot time unreadable' };
  if (bootMs <= prevAliveMs) return { down: false, gapMs, reason: 'no reboot (sleep)' };
  return { down: true, gapMs, reason: 'rebooted' };
}

/** Does a launchd StartCalendarInterval entry match this local Date? */
function slotMatches(entry, d) {
  return (entry.Minute === undefined || entry.Minute === d.getMinutes())
    && (entry.Hour === undefined || entry.Hour === d.getHours())
    && (entry.Day === undefined || entry.Day === d.getDate())
    && (entry.Month === undefined || entry.Month === d.getMonth() + 1)
    && (entry.Weekday === undefined || entry.Weekday % 7 === d.getDay());
}

/** Latest scheduled slot (ms) in (startMs, endMs], or null. Local time, minute steps, capped at 14 days. */
function latestSlotInWindow(entries, startMs, endMs) {
  if (!entries || !entries.length) return null;
  const floor = Math.max(startMs, endMs - 14 * 24 * HOUR);
  const d = new Date(endMs);
  d.setSeconds(0, 0);
  for (let t = d.getTime(); t > floor; t -= 60000) {
    const at = new Date(t);
    if (entries.some((e) => slotMatches(e, at))) return t;
  }
  return null;
}

/**
 * Which jobs to kickstart after real downtime: loaded, on the allow-list, and
 * one of the job's own calendar slots fell inside the downtime window.
 * @param {{loadedLabels:string[], schedules:Object<string,object[]>, downFromMs:number, nowMs:number}} a
 */
function catchUpPlan({ loadedLabels, schedules, downFromMs, nowMs, jobs = CATCH_UP_JOBS }) {
  const loaded = new Set(loadedLabels);
  const out = [];
  for (const j of jobs) {
    if (!loaded.has(j.label)) continue;
    const slot = latestSlotInWindow(schedules[j.label], downFromMs, nowMs);
    if (slot === null) continue;
    if (j.maxLateHours !== undefined && nowMs - slot > j.maxLateHours * HOUR) continue;
    out.push(j.label);
  }
  return out;
}

/** One controlled gc per night, in the 03:00-05:59 local window. */
function gcDue({ lastGcMs, nowMs, localHour, minGapMs = 20 * HOUR }) {
  if (localHour < 3 || localHour > 5) return false;
  if (!Number.isFinite(lastGcMs) || lastGcMs <= 0) return true;
  return nowMs - lastGcMs >= minGapMs;
}

/**
 * Arguments for the nightly gc of one repo. BRO-9661: git maps whole pack files
 * into memory by default, and mapped pages count as RSS. Once the main repo's
 * pack reached 4.6 GiB the gc crossed the guard's 6 GB cap and was killed every
 * night from 2026-12-29, leaving 11.3 GiB of loose objects. The two packedGit
 * limits bound the mapping: same repo, 4.7 GB peak instead of 7.5 and it finishes.
 */
function gcArgs(repo) {
  return ['-C', repo,
    '-c', 'gc.auto=0', '-c', 'pack.threads=2', '-c', 'pack.windowMemory=512m',
    '-c', 'pack.deltaCacheSize=128m',
    '-c', 'core.packedGitWindowSize=32m', '-c', 'core.packedGitLimit=512m',
    'gc', '--quiet'];
}

/** The repos the nightly gc covers. MAC_RESILIENCE_REPOS (colon-separated) overrides the
 *  list, for testing on a small repo. The account's home, not $HOME: the Done gate runs
 *  check-mac-git-gc.js with an empty HOME. */
function gcRepos() {
  if (process.env.MAC_RESILIENCE_REPOS) return process.env.MAC_RESILIENCE_REPOS.split(':');
  const home = os.userInfo().homedir;
  return ['Broadwayscore', 'Broadwayscore/data/review-texts', 'broadway-scorecard-data', 'BroadwayScorecard-app'].map((r) => path.join(home, r));
}

/** Results file, keyed by repo path. MAC_RESILIENCE_GC_RECORDS overrides it, for tests. */
const gcRecordsPath = () => process.env.MAC_RESILIENCE_GC_RECORDS
  || path.join(os.userInfo().homedir, 'Library', 'Application Support', 'broadwayscore', 'mac-resilience-gc-results.json');

function readGcRecords() {
  try { return JSON.parse(fs.readFileSync(gcRecordsPath(), 'utf8')) || {}; } catch { return {}; }
}

const GC_FAILURES_TO_FILE = 2; // one bad night can be a busy Mac; two in a row is not
const GC_REFILE_MS = 7 * 24 * HOUR;

/** Record of one repo after a gc ({lastOkAt?, failures, lastError?, filedAt?}). */
function gcRecord(prev, { ok, error, nowMs }) {
  const at = new Date(nowMs).toISOString();
  if (ok) return { lastOkAt: at, failures: 0 };
  return { ...(prev || {}), failures: ((prev && prev.failures) || 0) + 1, lastError: String(error || 'failed').slice(0, 300), lastFailedAt: at };
}

const gcFailing = (rec) => Boolean(rec) && rec.failures >= GC_FAILURES_TO_FILE;

const GC_OVERDUE_MS = 72 * HOUR;

/** 'ok', 'FAILING' or 'OVERDUE' (no success in 3 days: the worker may not be running at all). */
function gcHealthState(rec, nowMs) {
  if (gcFailing(rec)) return 'FAILING';
  return nowMs - Date.parse(rec && rec.lastOkAt) < GC_OVERDUE_MS ? 'ok' : 'OVERDUE';
}

/** Repos whose gc failed GC_FAILURES_TO_FILE times in a row and have no recent card. */
function gcReposToFile(records, nowMs) {
  return Object.keys(records || {}).filter((repo) => {
    const rec = records[repo];
    const filed = Date.parse(rec && rec.filedAt);
    return gcFailing(rec) && !(Number.isFinite(filed) && nowMs - filed < GC_REFILE_MS);
  });
}

/** linear-brain.js arguments for the card about repos whose gc keeps failing. */
function gcCardArgs(records, repos) {
  const notes = [
    'The nightly git cleanup on the Mac Studio keeps failing, so loose git objects pile up (2 to 3 GiB a day in the main repo) until app simulator tests are refused for lack of disk:',
    ...repos.map((r) => `- ${r}: failed ${records[r].failures} nights in a row, last success ${records[r].lastOkAt || 'not recorded'}, last error: ${records[r].lastError}`),
    '',
    '1. `~/Library/Logs/mac-resilience-gc.log` has every run. `git -C <repo> count-objects -vH` shows what is waiting (`size`).',
    '2. Fix the cause in `gcArgs` (scripts/lib/mac-resilience.js) or `runCappedGc` (scripts/mac-resilience-guard.js). Do not raise the memory cap without a measured peak.',
    '3. Then run it: `node scripts/mac-resilience-guard.js --gc-now`. It works in the background for about 15 minutes; the check below passes once the log shows every repo with exit=0.',
    '',
    'Background: BRO-9661, BRO-8530.',
    '',
    '## Acceptance criteria',
    'VERIFY: node scripts/check-mac-git-gc.js',
  ].join('\n');
  return ['create', 'Nightly git cleanup keeps failing on the Mac Studio', '--priority', '2', '--dispatch',
    '--mac-only', 'git repositories and disk on the Mac Studio: only a session there can see or clean them',
    '--condition-key', 'mac-git-gc-failing', '--source', 'mac-resilience-guard', '--notes', notes];
}

const STALE_LOCK_MIN_AGE_MS = 24 * HOUR;

/** BRO-8617: which git *.lock candidates ({path,size,mtimeMs}) are stale: empty and >=24h old. Caller still checks lsof. */
function planStaleLockRemovals(candidates, nowMs, minAgeMs = STALE_LOCK_MIN_AGE_MS) {
  return (candidates || []).filter((c) => c && /\.lock$/.test(String(c.path))
    && c.size === 0 && Number.isFinite(c.mtimeMs) && nowMs - c.mtimeMs >= minAgeMs);
}

module.exports = {
  STALE_LOCK_MIN_AGE_MS,
  planStaleLockRemovals,
  CATCH_UP_JOBS,
  parseEtime,
  parsePs,
  isRepackish,
  planRepackKills,
  detectDowntime,
  slotMatches,
  latestSlotInWindow,
  catchUpPlan,
  gcDue,
  gcArgs,
  gcRepos,
  gcRecordsPath,
  readGcRecords,
  gcRecord,
  gcFailing,
  gcHealthState,
  gcReposToFile,
  gcCardArgs,
};
