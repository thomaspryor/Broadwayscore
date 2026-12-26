/**
 * Enrich a feedback run report with the outcomes only the workflow step knows.
 *
 * scripts/process-feedback.js writes the report BEFORE anything is dispatched —
 * it can say what it planned, never what landed. process-feedback.yml's
 * issue-creation step is where issue numbers and per-dispatch success/failure
 * become known, and scripts/notify-feedback-outcomes.js turns the merged result
 * into the owner's email.
 *
 * This lives in a module rather than inline in the workflow YAML because the
 * matching below is the part that can silently lie: if a submission fails to
 * match its report entry, the owner is emailed "no action taken" for work that
 * actually succeeded — a quieter version of the exact GH #543 failure this
 * whole report exists to end. Inline YAML cannot be unit tested; this can.
 *
 * Colocated test: tests/unit/feedback-run-report.test.mjs
 */

/**
 * Mirrors submissionId() in scripts/process-feedback.js — keep them identical.
 * The Formspree submissions API returns `_date` (an ISO timestamp), NOT
 * `_id`/`id`/`createdAt`; the fallbacks are future-proofing. These two
 * functions diverging once before caused 15+ duplicate emails to one submitter
 * (2026-06-10), which is why the note is repeated in both places.
 */
function submissionId(sub) {
  return (sub && (sub._id || sub.id || sub.createdAt || sub._date)) || null;
}

/**
 * Find the report entry for a submission, by ID then by exact message text.
 *
 * The message fallback exists because an unmatched entry is worse than useless:
 * the email would report the submission as unhandled while the dispatch it is
 * missing already ran. Returns null when genuinely absent (e.g. a pending
 * diagnosis drained from a PREVIOUS run, whose report is long gone) — callers
 * treat null as "nothing to enrich", never as an error.
 */
function findReportItem(report, submission) {
  if (!report || !Array.isArray(report.items) || !submission) return null;
  const id = submissionId(submission);
  if (id) {
    const byId = report.items.find((i) => i && i.submissionId === id);
    if (byId) return byId;
  }
  if (submission.message) {
    return report.items.find((i) => i && i.message && i.message === submission.message) || null;
  }
  return null;
}

/** Attach the GitHub issue number created for a submission. */
function recordIssue(report, submission, issueNumber) {
  const entry = findReportItem(report, submission);
  if (!entry) return false;
  entry.issueNumber = issueNumber;
  return true;
}

/**
 * Append one dispatch attempt and whether it landed.
 *
 * Failures are recorded, not swallowed: "I tried to run gather-reviews and
 * GitHub rejected it" must reach the owner as loudly as a parked request. The
 * email ranks that state ("COULD NOT START THE WORK", rank 0 in
 * notify-feedback-outcomes.js describeOutcome) above everything else.
 */
function recordDispatch(report, submission, action, ok, error) {
  const entry = findReportItem(report, submission);
  if (!entry) return false;
  if (!Array.isArray(entry.dispatches)) entry.dispatches = [];
  entry.dispatches.push({
    workflow: (action && action.workflow) || null,
    kind: (action && action.kind) || null,
    // Codex /ship-check review of BRO-4659: describeDispatchesPlainly() in
    // content-request-routing.js falls back to inputs.shows/inputs.show_id
    // when there's no inputs.title — but those two fields hold the raw show
    // ID (missing-image/missing-reviews actions), not a title, so the
    // owner's "ALREADY BEING HANDLED" email printed IDs instead of names.
    // showTitle was computed on the action already; just carry it through.
    showTitle: (action && action.showTitle) || null,
    inputs: (action && action.inputs) || {},
    ok: Boolean(ok),
    error: error || null,
  });
  return true;
}

/**
 * The planner's actions for one pending entry.
 *
 * WHY THIS IS A FUNCTION AND NOT AN INLINE PROPERTY READ (2026-08-05):
 * process-feedback.js pushes `{ item, submission, diagnosis, contentActions }`,
 * so the actions live on the ENTRY. The workflow YAML read
 * `item.contentActions` instead, which is always undefined — so from the day
 * content routing shipped (2026-08-04) it dispatched exactly nothing. Every
 * content request was labelled needs-review and parked, indistinguishable from
 * the pre-routing behaviour it was built to replace. GH #542 died that way, and
 * so did #546, a verbatim resubmission, even though the planner logged
 * "2 action(s) will be dispatched".
 *
 * The shape now lives in one tested place instead of being restated in YAML,
 * where no test could ever reach it. The `item` fallback keeps pending entries
 * written by the old code readable.
 */
function readContentActions(entry) {
  if (!entry) return [];
  if (Array.isArray(entry.contentActions)) return entry.contentActions;
  if (entry.item && Array.isArray(entry.item.contentActions)) return entry.item.contentActions;
  return [];
}

/** Actions that name a workflow, i.e. the ones that can actually be dispatched. */
function dispatchableActions(entry) {
  return readContentActions(entry).filter((a) => a && a.workflow);
}

// Real use (Dec 2026 ledger): at most 2 per message and 5 a day.
const MAX_DISPATCHES_PER_MESSAGE = 6;
const MAX_DISPATCHES_PER_DAY = 20;

/** Runs started for reader messages in the last 24 hours (ledger rows with no workflow started nothing). */
function countRecentEntries(ledger, now = Date.now()) {
  const entries = (ledger && ledger.entries) || [];
  return (Array.isArray(entries) ? entries : Object.values(entries))
    .filter((e) => e && e.workflow && now - Date.parse(e.requestedAt) < 24 * 3600 * 1000).length;
}

/**
 * A message past either limit starts nothing and parks whole: a parked issue becomes a worker card,
 * while an issue with one started action is labelled auto-dispatched and its other asks are never read again.
 */
function capFeedbackDispatches(actions, { startedToday = 0 } = {}) {
  const wanted = (actions || []).filter((a) => a && a.workflow).length;
  if (wanted <= Math.min(MAX_DISPATCHES_PER_MESSAGE, MAX_DISPATCHES_PER_DAY - startedToday)) return actions || [];
  return (actions || []).map((a) => (a && a.workflow
    ? { kind: 'unroutable', reason: `${a.kind} ask for "${a.showTitle || a.title || a.showId || 'a show'}" is past the automatic limit (${MAX_DISPATCHES_PER_MESSAGE} per message, ${MAX_DISPATCHES_PER_DAY} a day); not auto-dispatched` }
    : a));
}

module.exports = {
  countRecentEntries,
  capFeedbackDispatches,
  submissionId,
  findReportItem,
  recordIssue,
  recordDispatch,
  readContentActions,
  dispatchableActions,
};
