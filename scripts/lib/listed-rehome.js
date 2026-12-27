'use strict';
/**
 * BRO-10035: move a hand-listed set of reviews from the page they were filed on to the earlier (or later) run they
 * review. scripts/apply-orphan-production.js --rehome finds its files by title, market and note, and skips every
 * "Cross-market" note: exactly the London reviews parked on a later Broadway page. Here the plan's author has already
 * matched each file to a dated run, so the list decides and these checks only refuse what must never move.
 */
const { clearWrongProductionFlags, clearHeldReason } = require('./wrong-production-clear');
const { reviewDateMs, parseDate, urlKey, DAY } = require('./orphan-production-clusters');

const BEFORE_DAYS = 14; // previews are reviewed, and a month-only date reads as the 15th
const AFTER_DAYS = 45; // same slack the orphan definition uses

/** Why this review must not move to `target`, or null. */
function listedRehomeProblem(j, target, { destExists = false, liveUrlsOnTarget = new Set() } = {}) {
  if (!target) return 'target-show-missing';
  if (!j || typeof j !== 'object') return 'unreadable';
  if (j.wrongShow) return 'wrong-show';
  if (j.duplicateOf) return 'duplicate';
  if (clearHeldReason(j, { noOverrideStamp: true })) return 'held-approved-fix';
  const ms = reviewDateMs(j);
  const from = parseDate(target.previewsStartDate || target.openingDate);
  const to = parseDate(target.closingDate);
  if (!ms || !from || !to) return 'no-date';
  if (ms < from - BEFORE_DAYS * DAY || ms > to + AFTER_DAYS * DAY) return 'outside-run';
  if (destExists) return 'already-on-target';
  if (j.url && liveUrlsOnTarget.has(urlKey(j.url))) return 'same-url-on-target';
  return null;
}

/** The review as it is stored on the new page. The input is not changed. */
function rehomedReview(j, target, fromId, now = new Date()) {
  const d = structuredClone(j);
  clearWrongProductionFlags(d, { source: 'rehome-listed-reviews.js', reason: `BRO-10035 rehomed to ${target.id}`, noOverrideStamp: true });
  d.reroutedFrom = fromId;
  d.reroutedAt = now.toISOString();
  d.showId = target.id;
  d.showTitle = target.title;
  return d;
}

module.exports = { listedRehomeProblem, rehomedReview, BEFORE_DAYS, AFTER_DAYS };
