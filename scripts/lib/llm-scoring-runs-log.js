'use strict';
/**
 * llm-scoring-runs-log.js — what data/llm-scoring-runs.json keeps, shared by the
 * writer (llm-scoring-cost-recording.js) and the push merge
 * (merge-llm-scoring-runs.js). Both must apply it, or the push puts the bulk
 * back (BRO-10090). No fs access here: core-data-merge-registry.js loads the
 * merge (safe-form-allowlist.test.mjs).
 */

/**
 * Keep at least 100 summaries, plus every summary
 * that completed on or after 00:00Z two UTC days before the newest one's day.
 * The daily spend job (check-provider-spend.js) sums YESTERDAY's whole UTC day
 * the next morning; with only "100 rows + last 24h" kept, that day's early runs
 * were already gone on 9 of 20 days checked (BRO-7576, 2026-10-27..11-15). It
 * also re-measures the day before that, for summaries that landed late, which
 * is the second day (BRO-10090: the push merge used to keep those rows by accident).
 */
const MAX_RUNS_KEPT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 00:00Z two UTC days before the day `iso` falls on (NaN when unparseable). */
function retentionCutoffMs(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return NaN;
  return Date.parse(`${new Date(t).toISOString().slice(0, 10)}T00:00:00Z`) - 2 * DAY_MS;
}

/**
 * What the log stores for one run: the summary with its per-show `validation`
 * list (one record per show in the catalogue, 1.3 MB pretty-printed on
 * 2026-12-27, read by nothing) reduced to counts. 27 such rows were 32 of the
 * file's 35.6 MB, heading for GitHub's 100 MiB push limit (BRO-10090). Applied
 * to old rows too, here and in merge-llm-scoring-runs.js. Pure.
 */
function logRow(summary) {
  if (!summary || !Array.isArray(summary.validation)) return summary;
  const { validation, ...row } = summary;
  row.validationSummary = { shows: validation.length, disagreements: validation.filter((v) => v && v.hasDisagreement).length };
  return row;
}

/** The rows the log keeps: the last MAX_RUNS_KEPT plus every one completed since `cutoffMs`. Pure. */
function pruneRuns(runs, cutoffMs) {
  if (runs.length <= MAX_RUNS_KEPT) return runs;
  return runs.filter((r, i) => i >= runs.length - MAX_RUNS_KEPT || Date.parse(r?.completedAt) >= cutoffMs);
}

module.exports = { logRow, pruneRuns, retentionCutoffMs };
