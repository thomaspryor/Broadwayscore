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

// Race closure (BRO-9353): the pre-deploy check runs ~2 min before this run goes live, so a
// newer run can go live inside that window and this one then replaces it. After going live,
// this run looks for a READY production deployment whose commit contains ours and more (the
// workflow then redeploys main's tip). candidates: [{ url, sha, created }]; compare(base, head)
// returns GitHub's compare status for base...head ('ahead' = head is newer). Returns the
// deployment to restore, or null.
function findNewerReady({ ourSha, candidates, compare }) {
  if (!ourSha || !Array.isArray(candidates) || typeof compare !== 'function') return null;
  const bySha = new Map(); // newest-created deployment per commit
  for (const c of candidates) {
    if (!c || !c.url || !c.sha || c.sha === ourSha) continue;
    const cur = bySha.get(c.sha);
    if (!cur || (Number(c.created) || 0) > (Number(cur.created) || 0)) bySha.set(c.sha, c);
  }
  let best = null;
  for (const c of bySha.values()) {
    if (compare(ourSha, c.sha) !== 'ahead') continue;
    if (!best || compare(best.sha, c.sha) === 'ahead') best = c;
  }
  return best;
}

// True when commit `head` contains `base` (same commit or newer on the same line).
const contains = (compare, base, head) => base === head || ['ahead', 'identical'].includes(compare(base, head));

// --heal decision. live: commit the domain serves (null = unknown). Dispatch only when this run
// is the one serving, a READY deployment holds newer code, redeploying main would bring that code
// back (main contains it; if main moved backwards a redeploy would loop), and no deploy run that
// already contains it is queued or running (several stale runs losing the same race must start
// one redeploy, not one each). mainSha: main's tip (null = unknown, assume it contains it).
// pending: [{ id, sha }] workflow_dispatch deploy runs queued or in progress.
function healDecision({ ourSha, live, candidates, compare, mainSha = null, pending = [] }) {
  if (!ourSha) return { dispatch: false, reason: 'no commit for this run' };
  if (!live) return { dispatch: false, reason: 'domain lookup failed; cannot tell what is serving', warn: true };
  if (live !== ourSha) return { dispatch: false, reason: `domain serves ${live.slice(0, 10)}, not this run` };
  const newer = findNewerReady({ ourSha, candidates, compare });
  if (!newer) return { dispatch: false, reason: 'no newer READY production deployment; this run stays live' };
  const what = `READY deployment ${newer.url} holds ${newer.sha.slice(0, 10)}, newer than this run's ${ourSha.slice(0, 10)}`;
  if (mainSha && !contains(compare, newer.sha, mainSha)) {
    return { dispatch: false, warn: true, reason: `${what}, but main ${mainSha.slice(0, 10)} does not contain it; a redeploy of main would not restore it` };
  }
  const covering = (pending || []).find((r) => r && r.sha && contains(compare, newer.sha, r.sha));
  if (covering) return { dispatch: false, reason: `${what}; deploy run ${covering.id} (${covering.sha.slice(0, 10)}) is already on its way` };
  return { dispatch: true, reason: what, newer };
}

module.exports = { decideFreshness, compareApiPath, findNewerReady, healDecision };
