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
 *   2. detectDowntime + catchUpPlan: after a gap, kickstart the daily jobs
 *      that missed their calendar slot.
 *   3. gcDue: one controlled, niced, memory-capped gc per night instead.
 */

const HOUR = 3600 * 1000;

// Daily/weekly launchd jobs that are safe to run late (idempotent, no
// time-of-day side effect). Deliberately excluded: morning-digest (sent by the
// GitHub Action since BRO-6764), wsj-cookie-refresh (monthly, needs a browser),
// claude-token-soak (one-off).
const CATCH_UP_JOBS = [
  { label: 'com.broadwayscore.gap-recovery-nightly' },
  { label: 'com.broadwayscorecard.feedback-overnight' },
  { label: 'com.broadwayscore.backfill-gather' },
  { label: 'com.broadwayscore.worktree-gc' },
  { label: 'com.broadwayscore.predispatch-queue-audit' },
  { label: 'com.broadwayscore.digest-autofix' },
  { label: 'com.broadwayscore.infra-gate-registration' },
  { label: 'com.broadwayscore.hook-liveness' },
  { label: 'com.broadwayscore.worktree-gc-freshness' },
  { label: 'com.broadwayscore.claude-auth-health' },
  { label: 'com.tompryor.claude-token-health' },
  // Weekly. Its own lock skips it if it already ran today; only worth running
  // on the Sunday it exists for (the newsletter goes out Monday).
  { label: 'com.broadwayscore.newsletter-sunday-review', weekdayET: 0 },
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

const GIT_BIN = String.raw`(?:^|/)git(?:\s+-[cC]\s+\S+)*\s+`;
const AUTO_ROOT = new RegExp(GIT_BIN + String.raw`(?:maintenance\s+run\b.*--auto\b|gc\b.*--auto\b)`);
const REPACK_ROOT = new RegExp(GIT_BIN + String.raw`(?:gc|repack|maintenance\s+run)\b`);
// Repack-spawned pack-objects writes into objects/pack/.tmp-*; fetch/push
// pack-objects use --stdout and are never touched.
const REPACK_PACK_OBJECTS = /(?:^|\/)git(?:-core\/git)?\s+pack-objects\b.*\bobjects\/pack\/\.tmp-/;

function isRepackish(args) {
  return AUTO_ROOT.test(args) || REPACK_ROOT.test(args) || REPACK_PACK_OBJECTS.test(args);
}

/**
 * Decide which pids to kill. A "root" is a repack-ish process whose parent is
 * not repack-ish (detached maintenance is reparented to launchd, pid 1).
 * Auto roots are always killed (gc.auto is meant to be 0 on this Mac). Of the
 * remaining roots, the oldest survives and the rest are killed. Killing a root
 * includes its whole descendant tree.
 * @param {{pid:number,ppid:number,etimeSec:number,args:string}[]} procs
 * @param {{maxConcurrent?:number, protectPids?:number[]}} [opts]
 * @returns {{kill:number[], reasons:string[]}}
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
  // Protected roots (our own controlled gc) always count against the cap first.
  survivors.sort((a, b) => (protect.has(b.pid) - protect.has(a.pid)) || (b.etimeSec - a.etimeSec));
  for (const r of survivors.slice(maxConcurrent)) {
    if (protect.has(r.pid)) continue;
    tree(r).forEach((pid) => kill.add(pid));
    reasons.push(`excess concurrent repack pid ${r.pid}`);
  }
  return { kill: [...kill].sort((a, b) => a - b), reasons, repackCount: repackish.length };
}

/**
 * Was the Mac down (off, frozen, asleep or logged out) since the last tick?
 * A missing stamp (first run after install) is never a gap.
 */
function detectDowntime({ prevAliveMs, nowMs, thresholdMs = 3 * HOUR }) {
  if (!Number.isFinite(prevAliveMs) || prevAliveMs <= 0) return { down: false, gapMs: 0 };
  const gapMs = nowMs - prevAliveMs;
  return { down: gapMs >= thresholdMs, gapMs };
}

/** Weekday (0=Sun) in America/New_York. */
function weekdayET(nowMs) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(new Date(nowMs));
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(name);
}

/**
 * Which jobs to kickstart after a gap. Only labels launchd actually has loaded,
 * so a retired/unloaded job is never resurrected.
 */
function catchUpPlan({ loadedLabels, nowMs, jobs = CATCH_UP_JOBS }) {
  const loaded = new Set(loadedLabels);
  const wd = weekdayET(nowMs);
  return jobs
    .filter((j) => loaded.has(j.label))
    .filter((j) => j.weekdayET === undefined || j.weekdayET === wd)
    .map((j) => j.label);
}

/** One controlled gc per night, in the 03:00-05:59 local window. */
function gcDue({ lastGcMs, nowMs, localHour, minGapMs = 20 * HOUR }) {
  if (localHour < 3 || localHour > 5) return false;
  if (!Number.isFinite(lastGcMs) || lastGcMs <= 0) return true;
  return nowMs - lastGcMs >= minGapMs;
}

module.exports = {
  CATCH_UP_JOBS,
  parseEtime,
  parsePs,
  isRepackish,
  planRepackKills,
  detectDowntime,
  weekdayET,
  catchUpPlan,
  gcDue,
};
