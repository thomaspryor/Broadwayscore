'use strict';
/**
 * BRO-10035: move a hand-listed set of reviews from the page they were filed on to the earlier (or later) run they
 * review. scripts/apply-orphan-production.js --rehome finds its files by title, market and note, and skips every
 * "Cross-market" note: exactly the London reviews parked on a later Broadway page. Here the plan's author has already
 * matched each file to a dated run, so the list decides and these checks only refuse what must never move.
 */
const { clearWrongProductionFlags, clearHeldReason } = require('./wrong-production-clear');
const { quarantineBody, restoreBodyAfterMove } = require('./quarantine-body');
const { reviewDateMs, parseDate, urlKey, DAY } = require('./orphan-production-clusters');

const BEFORE_DAYS = 14; // previews are reviewed, and a month-only date reads as the 15th
const AFTER_DAYS = 45; // same slack the orphan definition uses

function runWindow(target) {
  const from = parseDate(target.previewsStartDate || target.openingDate);
  const to = parseDate(target.closingDate);
  return from && to ? [from - BEFORE_DAYS * DAY, to + AFTER_DAYS * DAY] : null;
}

/**
 * An approved fix that marks a review as a wrong production was decided about the page it sits on. Moving the review to
 * the run it does belong to agrees with that decision, so it neither blocks the move nor follows the review to its new
 * page. Every other approved fix still holds. (2026-12-27: BRO-7660 confirmed three such flags hours before their
 * run's page was added, and the whole batch of 148 moves was refused.)
 */
function withoutHostVerdict(j) {
  if (!Array.isArray(j.approvedFixes)) return j;
  const kept = j.approvedFixes.filter((a) => !(a && a.field === 'wrongProduction' && a.newValue === true));
  if (kept.length === j.approvedFixes.length) return j;
  const { approvedFixes: _host, ...rest } = j;
  return kept.length ? { ...rest, approvedFixes: kept } : rest;
}

/** Why this review must not move to `target`, or null. */
function listedRehomeProblem(j, target, { destExists = false, liveUrlsOnTarget = new Set(), allowUndated = false } = {}) {
  if (!target) return 'target-show-missing';
  if (!j || typeof j !== 'object') return 'unreadable';
  if (j.wrongShow) return 'wrong-show';
  if (j.duplicateOf) return 'duplicate';
  if (clearHeldReason(withoutHostVerdict(j), { noOverrideStamp: true })) return 'held-approved-fix';
  const ms = reviewDateMs(j);
  const win = runWindow(target);
  // allowUndated: the caller has other proof of the run, so no date, or a run with no closing date yet, is fine (heal-sibling-misroutes.js: the URL names the target's house).
  if ((!ms || !win) && !allowUndated) return 'no-date';
  if (ms && win && (ms < win[0] || ms > win[1])) return 'outside-run';
  if (destExists) return 'already-on-target';
  if (j.url && liveUrlsOnTarget.has(urlKey(j.url))) return 'same-url-on-target';
  return null;
}

/** The review as it is stored on the new page. The input is not changed. */
function rehomedReview(j, target, fromId, now = new Date()) {
  const d = structuredClone(withoutHostVerdict(j));
  clearWrongProductionFlags(d, { source: 'rehome-listed-reviews.js', reason: `BRO-10035 rehomed to ${target.id}`, noOverrideStamp: true });
  d.reroutedFrom = fromId;
  d.reroutedAt = now.toISOString();
  d.showId = target.id;
  d.showTitle = target.title;
  restoreBodyAfterMove(d, d.reroutedAt); // its text was set aside only because it reviews this run
  // The URL's date placed this review in the run. A stored date from outside it is a scrape error, and the rebuild's
  // date guard would flag the review straight back off the new page.
  const stored = parseDate(d.publishDate);
  const win = runWindow(target);
  if (stored && win && (stored < win[0] || stored > win[1])) {
    d.publishDateRejected = d.publishDate;
    d.publishDate = null;
  }
  return d;
}

/**
 * A held review can carry another review's body (a bad re-fetch nobody fixed while it was hidden). Once it counts, the
 * rebuild keeps one copy per text and drops the other, so An Act of God 2016 lost its NJ.com review to a moved 2015
 * file. The moved copy sets the borrowed body aside, with every score and verdict read from it, and is fetched again.
 */
const BODY_FIELDS = ['llmScore', 'llmMetadata', 'ensembleData', 'assignedScore', 'llmPullQuote', 'llmPullQuoteVerdictBand', 'contentVerification',
  'contentVerificationPrev', 'textWordCount', 'textStatus', 'textQuality', 'textFetchedAt', 'contentTier', 'contentTierReason', 'tierReason', 'isFullReview',
  'fetchAttempts', 'fetchTier', 'fetchMethod', 'sourceMethod', 'archivePath']; // attempts too: three failures stop a refetch
function setAsideBorrowedBody(d, twin) {
  if (!quarantineBody(d)) return false;
  for (const f of BODY_FIELDS) delete d[f];
  if (/unicode|llm|text|body|numeric|word|emoji|grade|regex/i.test(d.originalScoreSource || '')) for (const f of ['originalScore', 'originalScoreNormalized', 'originalScoreSource', 'scoreSource']) delete d[f];
  d.wordCount = 0;
  d.contentMismatchNote = `BRO-10035: the body was the text of ${twin}`;
  d.needsRefetch = true;
  return true;
}

module.exports = { setAsideBorrowedBody, listedRehomeProblem, rehomedReview, BEFORE_DAYS, AFTER_DAYS };
