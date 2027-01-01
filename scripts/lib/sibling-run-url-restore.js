'use strict';
/**
 * BRO-10350: review files whose address was replaced (urlCorrectedFrom) by the
 * address of ANOTHER run of the same title, which hides the right review as
 * wrong production. A candidate is a hidden file whose current publishDate sits
 * by a sibling run's opening and well away from this run's, or which carries the
 * class-a-sibling-run flag. A candidate is a page to open, not a verdict.
 */
const { baseTitle } = require('./same-title-sibling-guard');
const { parsePublishDate } = require('./review-date-checks');

const DAY = 86400000;
const SIB_BEFORE_DAYS = 45;
const SIB_AFTER_DAYS = 90;
// Runs of one title can open weeks apart (2:22: Noel Coward then Gielgud), so
// the sibling only has to be nearer than this run, which must be this far off.
const OWN_FAR_DAYS = 60;

function ms(value) {
  const d = value ? parsePublishDate(value) : null;
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isNaN(t) ? null : t;
}

function siblingsOf(show, allShows) {
  const key = baseTitle(show.title);
  if (!key) return [];
  return allShows.filter((s) => s.id !== show.id && baseTitle(s.title) === key);
}

/** @returns {null | {kind: 'flagged'|'date-by-sibling', sibling: string|null}} */
function sweepCandidate(review, show, allShows) {
  if (!review || !show || !review.urlCorrectedFrom || review.urlCorrectedFrom === review.url) return null;
  const flagged = [review.wrongProductionReason, review.wrongShowReason, review.flagReason]
    .some((r) => String(r || '').includes('class-a-sibling-run'));
  if (!flagged && !review.wrongProduction && !review.wrongShow) return null;
  const published = ms(review.publishDate);
  const own = ms(show.openingDate);
  let sibling = null;
  if (published !== null && own !== null && Math.abs(published - own) > OWN_FAR_DAYS * DAY) {
    const ownGap = Math.abs(published - own);
    let best = ownGap;
    for (const s of siblingsOf(show, allShows)) {
      const o = ms(s.openingDate);
      if (o === null || published < o - SIB_BEFORE_DAYS * DAY || published > o + SIB_AFTER_DAYS * DAY) continue;
      if (Math.abs(published - o) < best) { best = Math.abs(published - o); sibling = s.id; }
    }
  }
  if (sibling) return { kind: flagged ? 'flagged' : 'date-by-sibling', sibling };
  return flagged ? { kind: 'flagged', sibling: null } : null;
}

module.exports = { sweepCandidate, siblingsOf };
