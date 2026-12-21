'use strict';
/**
 * merge-llm-scoring-runs.js (BRO-9632)
 *
 * Git Data API push-fallback merge for data/llm-scoring-runs.json, a JSON
 * array of run summaries capped at 100 rows (llm-scoring-cost-recording.js
 * appendRunSummary). Without a registry entry push-via-git-api.sh overlays our
 * whole blob on the remote tip, deleting every row a concurrent scoring run
 * appended meanwhile; scoring-chain-budget.js then undercounts the day's spend.
 *
 * Base-aware three-way merge via json-three-way-merge.js's appendArrays mode
 * (the same merge the local autostash path uses for this file): theirs, then
 * the rows only ours appended; a side may drop a leading run of base (the cap).
 * Anything else (both sides rewrote rows, or no usable base) throws, which
 * makes push-via-git-api.sh abort that fallback attempt instead of clobbering.
 */
const { mergeJson } = require('./json-three-way-merge.js');

function mergeLlmScoringRuns(ours, remote, base) {
  // Absent side (push-via-git-api-merge.js passes null for an empty/missing blob):
  // nothing to reconcile against, so the present side stands.
  if (remote == null) return { merged: ours, stats: { total: Array.isArray(ours) ? ours.length : 0 } };
  if (ours == null) return { merged: remote, stats: { total: Array.isArray(remote) ? remote.length : 0 } };
  if (JSON.stringify(ours) === JSON.stringify(remote)) return { merged: ours, stats: { total: Array.isArray(ours) ? ours.length : 0 } };
  if (!Array.isArray(ours) || !Array.isArray(remote)) {
    throw new Error('merge-llm-scoring-runs: ours and remote must both be arrays');
  }
  if (!Array.isArray(base)) {
    throw new Error('merge-llm-scoring-runs: no base array; refusing a two-way guess');
  }
  const r = mergeJson(base, ours, remote, { appendArrays: true });
  if (!r.ok) {
    throw new Error('merge-llm-scoring-runs: sides diverged beyond append-only (conflict); refusing to overwrite');
  }
  return { merged: r.merged, stats: { total: r.merged.length } };
}

// reconcile-merged-json.js: without the run's true fork point (PUSH_RECONCILE_BASE)
// its merge-base fallback is the remote tip itself, which would let ours win; skip instead.
mergeLlmScoringRuns.requiresTrueBase = true;

module.exports = { mergeLlmScoringRuns };
