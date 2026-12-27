'use strict';
/**
 * merge-llm-scoring-runs.js (BRO-9632)
 *
 * Merge for data/llm-scoring-runs.json, a JSON array of run summaries
 * (llm-scoring-cost-recording.js appendRunSummary: append one row, keep the
 * last 100 plus rows inside the retention window). Used by both push paths:
 *   - push-via-git-api.sh (Git Data API fallback), which otherwise overlays
 *     our whole blob and deletes rows a concurrent scoring run appended;
 *   - push-with-retry.sh's post-rebase `reconcile-merged-json.js --always`,
 *     because a clean `rebase -X theirs` keeps only OUR tail append (873 tail
 *     rows replaced on main Dec 14-21). scoring-chain-budget.js sums costUsd
 *     from this file, so a lost row undercounts the day's spend.
 *
 * Policy: remote's rows, then each row only ours added (not in base, not in
 * remote; whole-record equality, so an amended-retry re-merge adds nothing).
 * Our own deletions (cap/retention prunes, possibly interior) are not
 * replayed; the merged list is pruned by the log's own rule instead (counted
 * from its last row's completedAt; that row's logKeepsSince says what its
 * writer had seen, not what to keep). Leaving the prune to the next writer
 * never worked: its push came back through here and remote's rows
 * returned (512 rows on 2026-12-27, the oldest 5 days old; BRO-10090). Every
 * side is compared and stored through logRow, so rows logged with a full
 * validation list shrink instead of reading as rewritten. If a row
 * ours added has the same run identity (startedAt|completedAt|runId|source)
 * as a DIFFERENT remote row, ours rewrote a row (e.g. a show-id rename)
 * while remote kept the old one: adding it would count that run twice, so
 * throw. Throwing aborts that API-fallback attempt; the local reconcile pass
 * fails open (keeps the rebased file, today's behaviour).
 */

const { logRow, pruneRuns, retentionCutoffMs } = require('./llm-scoring-runs-log.js');

const recKey = (r) => JSON.stringify(r);
const runKey = (r) => (r && typeof r === 'object'
  ? [r.startedAt, r.completedAt, r.runId, r.source].map((v) => (v == null ? '' : String(v))).join('|')
  : recKey(r));
const total = (a) => (Array.isArray(a) ? a.length : 0);

function mergeLlmScoringRuns(ours, remote, base) {
  // Absent side (push-via-git-api-merge.js passes null for an empty/missing blob).
  if (remote == null) return { merged: ours, stats: { total: total(ours) } };
  if (ours == null) return { merged: remote, stats: { total: total(remote) } };
  if (JSON.stringify(ours) === JSON.stringify(remote)) return { merged: ours, stats: { total: total(ours) } };
  if (!Array.isArray(ours) || !Array.isArray(remote)) {
    throw new Error('merge-llm-scoring-runs: ours and remote must both be arrays');
  }
  if (!Array.isArray(base)) {
    throw new Error('merge-llm-scoring-runs: no base array; cannot tell our new rows from shared ones');
  }
  [ours, remote, base] = [ours, remote, base].map((side) => side.map(logRow));
  const baseRecs = new Set(base.map(recKey));
  const remoteRecs = new Set(remote.map(recKey));
  const remoteRuns = new Map(remote.map((r) => [runKey(r), recKey(r)]));
  const added = [];
  for (const r of ours) {
    const k = recKey(r);
    if (baseRecs.has(k) || remoteRecs.has(k)) continue;
    const rk = runKey(r);
    if (remoteRuns.has(rk)) {
      throw new Error(`merge-llm-scoring-runs: ours rewrote run ${rk} that remote still holds differently; refusing to double-count`);
    }
    added.push(r);
    remoteRecs.add(k);
  }
  const all = [...remote, ...added];
  const cutoff = retentionCutoffMs(all[all.length - 1]?.completedAt);
  const merged = Number.isFinite(cutoff) ? pruneRuns(all, cutoff) : all;
  return { merged, stats: { total: merged.length, added: added.length } };
}

// reconcile-merged-json.js: without the run's true fork point (PUSH_RECONCILE_BASE)
// its merge-base fallback is the remote tip itself, which would let ours win; skip instead.
mergeLlmScoringRuns.requiresTrueBase = true;

module.exports = { mergeLlmScoringRuns };
