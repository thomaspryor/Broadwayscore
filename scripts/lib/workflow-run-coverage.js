#!/usr/bin/env node
/**
 * Pure detector for task #737's bug class: a workflow file registered on
 * GitHub Actions that has a LIFETIME run count of zero. Distinct from
 * `audit-workflow-activity.js`'s NEVER-RUN bucket, which flags on run
 * history alone and would false-positive on a workflow added an hour ago —
 * this adds an age floor (`minAgeDays`) so a brand-new workflow isn't
 * flagged before it's had a realistic chance to fire (manual dispatch,
 * first cron tick, etc).
 *
 * Callers own the GitHub API call — this function takes plain data so it's
 * unit-testable without network access (CLAUDE.md rule 15).
 */
'use strict';

/**
 * @param {object} opts
 * @param {Array<{file: string, createdAt: string|number|Date}>} opts.workflows
 *   Every workflow file to consider, with its GitHub Actions registration
 *   timestamp (the `created_at` field from `GET /repos/{o}/{r}/actions/workflows/{id}`).
 * @param {Record<string, number>} opts.runCountsByFile
 *   Lifetime run count per workflow filename (the `total_count` field from
 *   `GET .../actions/workflows/{id}/runs?per_page=1`). A file absent from
 *   this map is treated as zero runs.
 * @param {string|number|Date} opts.now
 *   Reference "current time" for age calculation.
 * @param {number} [opts.minAgeDays=30]
 *   A zero-run workflow younger than this is not flagged — it just hasn't
 *   had a realistic chance to fire yet.
 * @param {Iterable<string>} [opts.exemptFiles]
 *   Workflow filenames that opted out with a `# never-run-ok: <reason>` line
 *   (manual tools meant to sit idle until pressed; BRO-8728). Never flagged.
 * @returns {string[]} filenames of workflows with zero lifetime runs that
 *   are older than minAgeDays. A workflow with a missing/unparseable
 *   createdAt is treated as infinitely old (flagged if it has zero runs) —
 *   missing registration data should never hide a real "never ran" case.
 * @param {string|number|Date|null} [opts.retentionHorizon]
 *   Earliest moment from which GitHub still keeps this repo's run history
 *   (see findRunRetentionHorizon). GitHub prunes old runs on a sliding
 *   window, so a workflow registered BEFORE the horizon can show a run count
 *   of zero only because its runs aged out: its lifetime count is not
 *   observable, and it is not flagged (BRO-9200: discover-historical-shows,
 *   verify-existing-reviews, then cleanup-multishow-flags surfaced one a day
 *   as the window slid past their last runs). Omitted or null keeps the old
 *   behavior.
 */
function findNeverRunWorkflows({ workflows, runCountsByFile, now, minAgeDays = 30, exemptFiles, retentionHorizon = null }) {
  const nowMs = toMs(now);
  const offenders = [];
  const exempt = new Set(exemptFiles || []);
  const horizonMs = retentionHorizon == null ? null : toMs(retentionHorizon);

  for (const wf of workflows || []) {
    if (exempt.has(wf.file)) continue;
    const runCount = runCountsByFile?.[wf.file] ?? 0;
    if (runCount > 0) continue;

    const createdMs = toMs(wf.createdAt);
    if (horizonMs !== null && createdMs !== null && createdMs < horizonMs) continue;
    const ageDays = createdMs === null ? Infinity : (nowMs - createdMs) / (1000 * 60 * 60 * 24);
    if (ageDays > minAgeDays) offenders.push(wf.file);
  }

  return offenders;
}

function toMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === 'number') return Number.isNaN(value) ? null : value;
  if (typeof value === 'string') {
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

const NEVER_RUN_OK_RE = /^[ \t]*#[ \t]*never-run-ok:[ \t]*\S+/;
const NEVER_RUN_OK_HEADER_LINES = 12;

/**
 * True when the workflow's header (first 12 lines, before any script body) carries a
 * `# never-run-ok: <reason>` line (a reason is required). A copy of the text inside a
 * run: block or heredoc further down must not exempt the whole workflow.
 */
function hasNeverRunOkMarker(raw) {
  return String(raw || '').split('\n').slice(0, NEVER_RUN_OK_HEADER_LINES).some((l) => NEVER_RUN_OK_RE.test(l));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Finds the run-retention horizon by binary search over whole UTC days: the
 * smallest day D (UTC midnight, inside [earliest, now]) such that at least one
 * run is retained with created_at < D. Every run older than the true oldest
 * retained run is gone, and that run sits in [D - 1 day, D), so D is a safe
 * (conservative) horizon: anything registered before D may have lost runs.
 *
 * Callers own the API call: `hasRunsBefore(isoDay)` resolves true when the
 * repo has a retained run created before that day (GitHub's
 * `GET .../actions/runs?created=<YYYY-MM-DD&per_page=1`, judged by a non-empty
 * workflow_runs array, not total_count, which can report a pruned ghost).
 * Costs about log2(days in range) calls. Returns null when no run exists in
 * the range at all.
 *
 * @param {object} opts
 * @param {(isoDay: string) => Promise<boolean>} opts.hasRunsBefore
 * @param {string|number|Date} opts.earliest lower bound (e.g. oldest workflow registration)
 * @param {string|number|Date} opts.now
 * @returns {Promise<number|null>} horizon in epoch ms, or null
 */
async function findRunRetentionHorizon({ hasRunsBefore, earliest, now }) {
  const dayFloor = (ms) => Math.floor(ms / DAY_MS);
  const startMs = toMs(earliest);
  const nowMs = toMs(now);
  if (startMs === null || nowMs === null) return null;
  let lo = dayFloor(startMs); // day index; runs before lo are assumed absent
  let hi = dayFloor(nowMs) + 1; // tomorrow: every retained run is before it
  const iso = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);
  if (!(await hasRunsBefore(iso(hi)))) return null;
  if (await hasRunsBefore(iso(lo))) return lo * DAY_MS; // runs predate every workflow: nothing pruned that matters
  // Invariant: no runs before lo, some runs before hi.
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await hasRunsBefore(iso(mid))) hi = mid;
    else lo = mid;
  }
  return hi * DAY_MS;
}

module.exports = { findNeverRunWorkflows, hasNeverRunOkMarker, findRunRetentionHorizon };
