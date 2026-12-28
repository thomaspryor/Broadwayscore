// GitHub issue bodies and comments written by process-feedback.yml's "Create
// Bug Diagnosis Issues" step. thomaspryor/Broadwayscore is a PUBLIC repo, so
// nothing here may carry the reader's name, email or message (BRO-4453). They
// live in the private store (scripts/lib/feedback-submitter-store.js), keyed by
// the submissionId that DIAGNOSIS_JSON carries. Moved out of the workflow YAML
// so tests/unit/feedback-submitter-store.test.mjs can prove that.

const { redactDiagnosis, submissionKey, scrubPublicText, scrubForPublic } = require('./feedback-submitter-store.js');
const { redactEmails } = require('./pii-scan.js');
const { oneLine } = require('./untrusted-text.js');
const { isReaderAsk } = require('./feedback-needs-work.js');
const { READER_ASK_OPENING, SPAM_RESCUED_NOTE } = require('./feedback-proposal.js');

// This body holds both reader-derived text and the DIAGNOSIS_JSON block that
// starts unattended edits, so nothing before the block may contain a line
// break or a comment marker: each value is one bounded line.
const prose = (v) => oneLine(v, 1500);
// Inside the block: still valid JSON, but `<` and `>` cannot form a marker.
const blockJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

const PRIVATE_NOTE = '_Reader name, email and message are kept in the private data repo (feedback-submitters.json), keyed by the submission id below._';

// The DIAGNOSIS_JSON payload that goes into the issue. submitterShow stays: it
// is the show the reader picked, which the fixers route on.
function buildPublicDiagnosisPayload({ diagnosis, submission, resolvedShow, showIds }) {
  return redactDiagnosis({
    ...diagnosis,
    showId: (resolvedShow && resolvedShow.id) || showIds[0] || null,
    showSlug: (resolvedShow && resolvedShow.slug) || null,
    showIds,
    submissionId: submissionKey(submission),
    submitterShow: oneLine(submission && submission.show, 120) || null,
  });
}

// `reader` is the store entry ({name, email, show, message}), used only to
// scrub LLM prose. Structured fields (show ids, slugs) are never name-scrubbed.
function buildBugDiagnosisBody({ item, submission, diagnosis, payload, showIds, reader }) {
  const d = scrubForPublic(diagnosis, reader, false);
  const summary = prose(scrubPublicText(item.summary, reader));
  return redactEmails([
    `## Bug Report: ${summary}`,
    `**Show:** ${oneLine(submission && submission.show, 120) || 'N/A'} | **Priority:** ${oneLine(item.priority, 20)}`,
    PRIVATE_NOTE,
    ...(item.spamRescued ? [SPAM_RESCUED_NOTE] : []),
    '',
    `## What's Happening`,
    prose(d.whatsHappening),
    '',
    `## What I Found`,
    ...(d.findings || []).map((f) => `- ${prose(f)}`),
    '',
    `## Proposed Fix`,
    prose(d.proposedFix),
    `**Confidence:** ${oneLine(d.confidence, 20)} | **Type:** ${oneLine(d.fixType, 40)}`,
    `**Files:** ${(d.relevantFiles || []).map((f) => oneLine(f, 160)).join(', ')}`,
    ...(showIds.length > 1 ? [`**Shows referenced:** ${showIds.join(', ')} (auto-fix will attempt all of them)`] : []),
    '',
    '---',
    `*Auto-diagnosed by feedback pipeline*`,
    '',
    `<!-- DIAGNOSIS_JSON`,
    blockJson(scrubForPublic(redactDiagnosis(payload), reader)),
    `DIAGNOSIS_JSON -->`,
  ].join('\n'));
}

// Issue titles carry the LLM summary, so they get the same scrub.
function buildIssueTitle(prefix, summary, reader) {
  return `${prefix}${oneLine(scrubPublicText(summary || 'no summary', reader)).substring(0, 60)}`;
}

/** Title prefix of an issue that has no diagnosis. feedback-card-filer.js strips it again. */
function needsReviewTitlePrefix(item, { willAutoDispatch = false } = {}) {
  if (item && item.contentRequest === true) return willAutoDispatch ? 'Content request auto-dispatched: ' : 'Content request needs review: ';
  return isReaderAsk(item) ? 'Reader idea or question: ' : 'Bug report needs manual review (auto-diagnosis failed): ';
}

// Content requests, ideas and questions, and reports with no diagnosis.
function buildNeedsReviewBody({ item, submission, contentActions = [], dispatchableCount = 0, isContentRequest, reader }) {
  const willAutoDispatch = isContentRequest && dispatchableCount > 0;
  const id = submissionKey(submission);
  return redactEmails([
    willAutoDispatch
      ? `Content-addition request from user feedback — routed to ${dispatchableCount} workflow dispatch(es) below (task #722). No manual action needed unless a dispatch fails.`
      : isContentRequest
      ? `Content-addition request from user feedback — needs data work (add show/reviews), not a code fix.`
      : isReaderAsk(item)
      ? `${READER_ASK_OPENING}: a worker settles it. A thank-you is not an outcome.`
      : `Auto-diagnosis failed for this feedback submission; the parked-feedback sweep files it as a worker card (card-parked-feedback.js).`,
    '',
    `**Show:** ${oneLine(submission && submission.show, 120) || 'N/A'} | **Priority:** ${oneLine(item.priority, 20) || 'unknown'}`,
    `**Summary:** ${prose(scrubPublicText(item.summary || 'no summary', reader))}`,
    PRIVATE_NOTE,
    ...(item.spamRescued ? [SPAM_RESCUED_NOTE] : []),
    ...(id ? [`**Submission id:** \`${id}\``] : []),
    ...(contentActions.length
      ? ['', '**Routing:**', ...contentActions.map((a) =>
          a.workflow
            ? `- \`${a.kind}\` → \`${a.workflow}\` (${oneLine(JSON.stringify(a.inputs || {}), 1000)})`
            : `- \`${a.kind}\` — unroutable: ${prose(scrubPublicText(a.reason || 'no reason given', reader))}`
        )]
      : []),
  ].join('\n'));
}

// BRO-7919: true when every planned action says the asked-for show is already
// live in the catalog: nothing left to do but reply. The planner
// (feedback-proposal.js routerAlreadyInCatalog) reads it to close the issue
// after emailing the owner the reply draft, with no root-cause button.
function isAlreadyInCatalog(contentActions) {
  const a = Array.isArray(contentActions) ? contentActions : [];
  return a.length > 0 && a.every((x) => x && x.alreadyInCatalog === true && x.showId && !x.workflow);
}

function buildDuplicateComment({ submission, reason, date = new Date().toISOString().split('T')[0] }) {
  const id = submissionKey(submission);
  return [
    `Another reader reported this on ${date}${id ? ` (submission id \`${id}\`)` : ''}.`,
    '',
    `_Matched as a duplicate (${reason}); folded in here instead of opening a new issue. ${PRIVATE_NOTE.replace(/^_|_$/g, '')}_`,
  ].join('\n');
}

module.exports = {
  buildIssueTitle,
  needsReviewTitlePrefix,
  buildPublicDiagnosisPayload,
  buildBugDiagnosisBody,
  buildNeedsReviewBody,
  isAlreadyInCatalog,
  buildDuplicateComment,
};
