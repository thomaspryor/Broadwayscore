'use strict';
/**
 * announced-past-run.js (BRO-7277): an undated 'announced' row whose run is already over.
 *
 * Discovery makes date-less 'announced' rows; months later the review collector finds reviews of a run that came and
 * went. Nothing could move such a row: Check 2d (blockAnnouncedCatchUp) rightly refuses to put a press night older than
 * ANNOUNCED_PROMOTE_MAX_STALE_DAYS on "Now Playing", every date enricher needs a date or a live listing, and
 * settle-missing-closings.js needs an openingDate. So each one became a "stale announced shows" card fixed by hand
 * (BRO-5522, 6815, 7216, 8049, 8144: 13 rows). The Playbill lookup added for them (BRO-8196) found 0 of 5 live.
 *
 * The reviews themselves prove the run: dated in the row's own id year, all in one stretch, and at least one names
 * the venue the row is filed at (that is what keeps an earlier or touring production of the same title out).
 * The row becomes 'closed' with the first review's day as an unconfirmed openingDate. settle-missing-closings.js then
 * looks for the real last day, and may reopen the row if the run turns out to be still on (mayReopen).
 * Runs in settle-missing-closings.js, not update-show-status.js: that workflow has no review-texts checkout.
 */
const { countsAsRunReview, namesVenue, reviewDay } = require('./opening-date-contradiction');
const { ANNOUNCED_PROMOTE_MAX_STALE_DAYS } = require('./announced-promotion');
const { runEnds, PAST_RUN_STATUS_SOURCE } = require('./missing-closing-settler');
const { FIRST_REVIEW_SOURCE } = require('./uk-regional-opening-date');

const DAY = 864e5;
// Broadway and West End rows get their dates from IBDB / Theatremonkey, and a wrong guess there reaches email selection.
const CATEGORIES = new Set(['off-broadway', 'off-west-end']);
const MAX_REVIEW_SPAN_DAYS = 60; // reviews further apart than this are not one opening
const FIELDS = ['status', 'statusSource', 'openingDate', 'openingDateSource'];
const diffDays = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / DAY);
const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** namesVenue, tried on each name a row's venue field carries ("Frank Shiner Theatre (Sheen Center)", "Pregones/PRTT"), and on short names in full ("AMT Theater"). */
function namesAnyVenue(show, text) {
  const names = String(show.venue || '').split(/[(),/]|\s+at\s+/).map((s) => s.trim()).filter(Boolean);
  if (names.some((venue) => namesVenue({ ...show, venue }, text))) return true;
  const full = squash(names[0]);
  return full.includes(' ') && /\b(?:theatre|theater|playhouse)$/.test(full) && ` ${squash(text)} `.includes(` ${full} `);
}

/**
 * @param {object} show shows.json row
 * @param {object[]} files parsed review-text JSON of the show
 * @param {{today: string, explainExclusion: Function}} opts
 * @returns {{openingDate: string, openingDateSource: string, statusSource: string, reviews: number}|{none: string}}
 */
function decideAnnouncedPastRun(show, files, { today, explainExclusion }) {
  if (!show || show.status !== 'announced' || !CATEGORIES.has(show.category)) return { none: 'not an announced off-Broadway / off-West End row' };
  if (show.previewsStartDate || show.openingDate || show.closingDate) return { none: 'has a date' };
  if ((show.priorRuns || []).length || show.humanCorrectedOpeningDate) return { none: 'prior runs or a human date' };
  const year = (String(show.id).match(/-(\d{4})$/) || [])[1];
  if (!year) return { none: 'no id year' };
  const reviews = (files || [])
    .filter((f) => countsAsRunReview(f) && !explainExclusion(f, show))
    .map((f) => ({ day: reviewDay(f.publishDate || f.date), text: f.fullText || '' }))
    .filter((r) => r.day && r.day <= today)
    .sort((a, b) => a.day.localeCompare(b.day));
  if (!reviews.length) return { none: 'no dated clean review' };
  const first = reviews[0].day;
  const last = reviews[reviews.length - 1].day;
  if (reviews.some((r) => r.day.slice(0, 4) !== year)) return { none: 'a review is from another year' };
  if (diffDays(today, last) <= ANNOUNCED_PROMOTE_MAX_STALE_DAYS) return { none: 'reviewed recently (Check 2d handles it)' };
  if (diffDays(last, first) > MAX_REVIEW_SPAN_DAYS) return { none: 'reviews too far apart to be one run' };
  if (!reviews.some((r) => namesAnyVenue(show, r.text))) return { none: 'no review names the venue' };
  if (reviews.some((r) => runEnds(r.text, first, r.day).some((e) => e.date >= today))) return { none: 'a review prints a later end' };
  return { openingDate: first, openingDateSource: FIRST_REVIEW_SOURCE, statusSource: PAST_RUN_STATUS_SOURCE, reviews: reviews.length };
}

/**
 * Close every such row in place.
 * @param {object[]} shows
 * @param {{todayFor: (show: object) => string, readFiles: (id: string) => object[], explainExclusion: Function}} deps
 * @returns {{show: object, before: object, reviews: number}[]} what changed, with the old values to put back
 */
function closeAnnouncedPastRuns(shows, { todayFor, readFiles, explainExclusion }) {
  const changed = [];
  for (const show of shows) {
    if (show.status !== 'announced' || !CATEGORIES.has(show.category)) continue;
    const d = decideAnnouncedPastRun(show, readFiles(show.id), { today: todayFor(show), explainExclusion });
    if (d.none) continue;
    const before = Object.fromEntries(FIELDS.map((k) => [k, show[k]]));
    Object.assign(show, { status: 'closed', statusSource: d.statusSource, openingDate: d.openingDate, openingDateSource: d.openingDateSource });
    changed.push({ show, before, reviews: d.reviews });
  }
  return changed;
}

module.exports = { decideAnnouncedPastRun, closeAnnouncedPastRuns, namesAnyVenue, CATEGORIES };
