'use strict';
// BRO-8621: pure decision for removing a CLEAN, IDLE, UNMERGED worktree.
// gc-merged-worktrees.sh used to KEEP every worktree with unmerged commits
// forever (only job-* ones were retired, after 3 days, by BRO-5378). On
// 2026-12-01 eleven idle ones held ~9GB. Removal is a plain
// `git worktree remove` (never --force) and the branch ref is kept, so no
// commit is lost. Every unknown signal keeps (fail toward KEEP).

const DEFAULT_IDLE_DAYS = 7;

// Signals are tri-state-safe: only an explicit `true` / `false` counts, so an
// undefined probe result (timeout, missing helper) can never allow removal.
function decideIdleRemove(s = {}) {
  const idleDays = Number.isFinite(s.idleDays) ? s.idleDays : DEFAULT_IDLE_DAYS;
  const checks = [
    [s.hasBranch === true, 'no branch ref (detached/unknown): branch would not be kept'],
    [s.isLocked === false, 'worktree is locked or lock state unknown'],
    [s.statusClean === true, 'git status not clean or unknown'],
    [s.idleForThreshold === true, `files changed within ${idleDays} days or age unknown`],
    [s.hasLiveLease === false, 'live job-lease or lease state unknown'],
    [s.openFiles === false, 'open files / live process pin, or lsof unknown'],
    [s.headMatchesBranch === true, 'worktree HEAD differs from branch tip or unknown'],
  ];
  for (const [ok, why] of checks) if (!ok) return { remove: false, reason: why };
  return { remove: true, reason: `clean, unlocked, no lease, no open files, idle >${idleDays}d` };
}

function boolArg(v) {
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return undefined;
}

function decideFromArgv(argv) {
  const a = {};
  for (const x of argv) {
    const m = /^--([a-z-]+)=(.*)$/.exec(x);
    if (m) a[m[1]] = m[2];
  }
  return decideIdleRemove({
    hasBranch: boolArg(a['has-branch']),
    isLocked: boolArg(a['is-locked']),
    statusClean: boolArg(a['status-clean']),
    idleForThreshold: boolArg(a['idle']),
    hasLiveLease: boolArg(a['has-live-lease']),
    openFiles: boolArg(a['open-files']),
    headMatchesBranch: boolArg(a['head-matches']),
    idleDays: a['idle-days'] === undefined ? undefined : Number(a['idle-days']),
  });
}

if (require.main === module) {
  const r = decideFromArgv(process.argv.slice(2));
  console.log(r.reason);
  process.exit(r.remove ? 0 : 1);
}

module.exports = { decideIdleRemove, decideFromArgv, DEFAULT_IDLE_DAYS };
