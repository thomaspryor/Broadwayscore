'use strict';
/**
 * morning-repairs.js (BRO-10359): run the repair jobs BEFORE the daily health check, so the morning digest lists what a
 * repair could not fix, not what no repair had reached yet. Measured 2026-12-30: the check starts 08:45-09:45 UTC while
 * the jobs that repair its rows ran 13:43-21:16 (review votes), 09-20 (casts) and 18-23 (coverage recheck).
 *
 * Pure decisions; the IO is in scripts/morning-repairs.js. Only jobs that are incremental, capped and outside the
 * shared shows-json-writer concurrency group belong here: GitHub keeps one pending run per group and cancels the older,
 * so a dispatch into a shared group can cancel somebody else's run.
 */
const MIN = 60_000;

/** `rows`: names of the health-check rows this job repairs. */
const REPAIRS = [
  { workflow: 'enrich-reviews.yml', inputs: {}, rows: ['Data quality: cv-wrongproduction lifetime sweep', 'Data quality: fulltext-mentions-show lifetime sweep', 'Quality: star-vs-score mismatch', 'Data quality: cross-outlet attribution drift', 'Data: review coverage holes'] },
  { workflow: 'backfill-cast.yml', inputs: { open_only: 'true' }, rows: ['Sync: cast coverage'] },
  { workflow: 'coverage-adversarial-probe.yml', inputs: { reverify: 'true' }, rows: ['Coverage: adversarial probe'] },
];

// Counted from the run's START: a repair reads the data as it was then. Two hours after its end let three of them pass on
// Dec 31 2026 while reviews changed at 09:29, after a repair that had started at 08:30, and they went on the digest.
const RECENT_MS = 45 * MIN;
const MAX_WAIT_MS = 75 * MIN;
// The digest's first send slot is 11:50 UTC and the check itself takes about 40 min.
const CUTOFF_UTC_HOUR = 10.75;
const DIGEST_SLOT_UTC_HOUR = 11.84;

/** When to stop waiting: 75 min, or earlier when that would hold today's digest. */
function waitUntil(startMs) {
  const day = new Date(startMs); day.setUTCHours(0, 0, 0, 0);
  const at = (h) => day.getTime() + h * 60 * MIN;
  const full = startMs + MAX_WAIT_MS;
  return startMs < at(DIGEST_SLOT_UTC_HOUR) ? Math.max(startMs, Math.min(full, at(CUTOFF_UTC_HOUR))) : full;
}

/**
 * What to do about one repair, from its workflow's newest runs: reuse a success that started in the last 45 min, wait for a run that
 * is already going, or start one. GitHub does not say which inputs a run had, so for a repair that needs inputs no other
 * run counts (it may be a one-show cast run): 'after' lets the going one end, then starts ours.
 */
function plan(repair, runs, nowMs) {
  const list = [...(runs || [])].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const going = list.find((r) => r.status !== 'completed');
  const ownInputs = Object.keys(repair.inputs).length > 0;
  if (going) return { action: ownInputs ? 'after' : 'wait', runId: going.id, url: going.html_url };
  const last = list.find((r) => r.conclusion === 'success');
  if (last && !ownInputs && nowMs - Date.parse(last.created_at) < RECENT_MS) return { action: 'reuse', url: last.html_url };
  return { action: 'start' };
}

/** The run our dispatch created: the oldest workflow_dispatch run that was not there before it (a dispatch returns no id). */
function ourRun(runs, knownIds) {
  return (runs || []).filter((r) => r.event === 'workflow_dispatch' && !knownIds.has(r.id))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0] || null;
}

/** One clause for a row that still warns although its repair was due, or '' when no repair covers it or none was tried. */
function repairNote(rowName, report) {
  const r = REPAIRS.find((x) => x.rows.includes(rowName));
  const got = r && report && report.repairs && report.repairs[r.workflow];
  if (!got) return '';
  if (got.result === 'success' || got.result === 'recent') return 'The automatic repair ran this morning and this is still listed.';
  return `The automatic repair did not finish this morning (${got.result}).`;
}

/** Add the clause to every warn/error row a repair covers. Row names stay as they are (history, tickets and dedup use them). */
function annotate(results, report) {
  for (const row of results || []) {
    if (row.status !== 'warn' && row.status !== 'error') continue;
    const note = repairNote(row.name, report);
    if (note) row.message = `${String(row.message || '').replace(/\.?\s*$/, '')}. ${note}`;
  }
  return results;
}

module.exports = { REPAIRS, RECENT_MS, MAX_WAIT_MS, waitUntil, plan, ourRun, repairNote, annotate };
