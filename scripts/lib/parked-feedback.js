'use strict';
/**
 * Parked reader feedback -> Linear work card (feedback #1192, 2026-11-19).
 *
 * process-feedback.js parks anything its router cannot act on as a GitHub
 * issue labelled `needs-review`. Nothing ever consumed that label: 14 parked
 * requests sat open (oldest 2026-07-31), including #1192, a reader handing us
 * the Dirty Dancing opening cast. The owner is told in the digest, but the
 * owner does not work issues; workers take Linear cards. So every parked
 * issue now gets exactly one dispatchable card, and the issue is labelled
 * `carded` so it is never filed twice.
 */

const CARDED_LABEL = 'carded';
const PARKED_LABEL = 'needs-review';
const { NOT_DONE_LABEL } = require('./reader-outcome-check.js');
const BUG_LABEL = 'bug-diagnosis';
const MIN_AGE_MS = 60 * 60 * 1000; // longer than the auto-fix run (40 min), which files the card itself

function labelNames(issue) {
  return (issue.labels || []).map((l) => (typeof l === 'string' ? l : l && l.name)).filter(Boolean);
}

/**
 * A report that was closed, emailed about, then reopened: the fix did not hold.
 * Its old `carded` and `reply-drafted` labels describe the first round, so the
 * sweep drops them and starts a second one (new card, new outcome email).
 */
function isReopenedReport(issue) {
  return !!issue && issue.state === 'open' && issue.state_reason === 'reopened' && labelNames(issue).includes('reply-drafted');
}

/**
 * Open reader reports older than MIN_AGE_MS that no worker has: a parked content
 * request (needs-review), or any bug report the auto-fixer left open, whatever
 * label it put on it. BRO-10023: reports labelled not-a-bug sat open for months
 * because only needs-review was read here.
 */
function selectParkedIssues(issues, now = Date.now(), minAgeMs = MIN_AGE_MS) {
  return (issues || []).filter((i) => {
    if (!i || i.state !== 'open' || i.pull_request) return false;
    const labels = labelNames(i);
    if (labels.includes(CARDED_LABEL) && !isReopenedReport(i)) return false;
    const parked = labels.includes(PARKED_LABEL) && (labels.includes('feedback-digest') || /needs review/i.test(i.title || ''));
    if (!parked && !labels.includes(BUG_LABEL)) return false;
    // Sent here by the end check (check-reader-outcomes.js): no auto-fix run is working on it, so do not wait the hour.
    if (labels.includes(NOT_DONE_LABEL)) return true;
    const created = Date.parse(i.created_at);
    return Number.isFinite(created) && now - created >= minAgeMs;
  });
}

module.exports = { selectParkedIssues, isReopenedReport, labelNames, CARDED_LABEL, PARKED_LABEL, BUG_LABEL, MIN_AGE_MS };
