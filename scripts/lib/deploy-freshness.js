'use strict';
// BRO-9353: never promote an older build over a newer live one.
// Each vercel-deploy run builds the commit it was triggered on, and runs can wait 20-60 min
// for a runner, so an older run can finish after a newer one. On Dec 14 2026 that put five
// older main commits live over f6cac8c49. The deploy step asks this before every attempt.
//
// compareStatus is GitHub's compare status for `<ours>...<live>`:
//   ahead     live has commits ours lacks, and ours is in its history: ours is older -> skip
//   identical same commit live: promote (a core-data-only rebuild still ships new data)
//   behind    ours is newer: promote
//   diverged  not on one line (should not happen on main): promote, say so
//   anything else (lookup failed, no live sha): promote, fail open, never strand a deploy
function decideFreshness({ ourSha, liveSha, compareStatus } = {}) {
  if (!ourSha) return { promote: true, reason: 'no commit for this run; fail open' };
  if (!liveSha) return { promote: true, reason: 'live production commit unknown; fail open' };
  if (compareStatus === 'ahead') return { promote: false, reason: `live ${liveSha.slice(0, 10)} already contains ${ourSha.slice(0, 10)} and newer commits` };
  if (compareStatus === 'identical') return { promote: true, reason: 'same commit as live (data rebuild)' };
  if (compareStatus === 'behind') return { promote: true, reason: `newer than live ${liveSha.slice(0, 10)}` };
  if (compareStatus === 'diverged') return { promote: true, reason: `diverged from live ${liveSha.slice(0, 10)}; promoting` };
  return { promote: true, reason: `compare unavailable (${compareStatus || 'none'}); fail open` };
}

// GitHub compare: base = this run's commit, head = live, so 'ahead' means live is newer.
const compareApiPath = (repo, ourSha, liveSha) => `repos/${repo}/compare/${ourSha}...${liveSha}`;

module.exports = { decideFreshness, compareApiPath };
