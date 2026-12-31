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
 * Replayed on 308 off-Broadway / off-West End shows of 2025-26 at the first day it could act: 305 were over, 3 still on.
 * To undo: the rows it closed carry statusSource 'announced-past-run'.
 * Runs in settle-missing-closings.js, not update-show-status.js: that workflow has no review-texts checkout.
 */
const { countsAsRunReview, namesVenue, reviewDay } = require('./opening-date-contradiction');
const { foldDiacritics } = require('./title-match');
const { ANNOUNCED_PROMOTE_MAX_STALE_DAYS } = require('./announced-promotion');
const { PAST_RUN_STATUS_SOURCE } = require('./missing-closing-settler');
const { FIRST_REVIEW_SOURCE } = require('./uk-regional-opening-date');

const DAY = 864e5;
// Broadway and West End rows get their dates from IBDB / Theatremonkey, and a wrong guess there reaches email selection.
const CATEGORIES = new Set(['off-broadway', 'off-west-end']);
const MAX_REVIEW_SPAN_DAYS = 60; // reviews further apart than this are not one opening
const diffDays = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / DAY);
const squash = (s) => foldDiacritics(String(s || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// "Frank Shiner Theatre (Sheen Center)" and "Pregones/Puerto Rican Traveling Theater" are two names of one house. A part
// counts only when it is a house's name: not a neighbourhood ("Dumbo") or a company ("Signature Theatre Company").
const HOUSE = /\b(?:theat(?:re|er)|playhouse|cent(?:re|er)|studios?|hall|stage|cabaret)\b/i;
const NOT_A_HOUSE = /\bcompany\b|\bmain ?stage\b/i;
/** Does the text name the row's house? namesVenue on the whole field, then on each house name in it, then a short name in full ("AMT Theater"). */
function namesAnyVenue(show, text) {
  if (namesVenue(show, text)) return true;
  const names = foldDiacritics(String(show.venue || '')).split(/[()/]/).map((s) => s.trim()).filter((s) => s.includes(' ') && HOUSE.test(s) && !NOT_A_HOUSE.test(s));
  return names.some((venue) => namesVenue({ ...show, venue }, text) || ` ${squash(text)} `.includes(` ${squash(venue)} `));
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
const DATE_RE = new RegExp(`\\b(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}|${MONTH}\\s+(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?)(?:,?\\s+(20\\d\\d))?`, 'gi');
const RUNS_TO = /\b(?:until|till|through|thru|to|clos(?:es|ing)(?: on)?|ends(?: on)?)\s+(?:the\s+)?(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?$/i;
const STILL_ON = /\bopen[- ]ended\b|\bopen run\b|\bindefinite(?:ly)?\b/i;
/**
 * Does a write-up hint that the run goes on today? Any date from today on counts, whatever the words around it: "booking
 * until 30 January" is no closing date (runEnds drops it) and "until 20 December" can be a year away (runEnds reads 200
 * days), yet neither show may be closed on its age.
 */
function mayStillBeOn(raw, published, today) {
  const text = String(raw || '');
  if (STILL_ON.test(text)) return true;
  for (const m of text.matchAll(DATE_RE)) {
    const month = MONTHS.indexOf((m[2] || m[3]).toLowerCase()) + 1;
    const md = `${String(month).padStart(2, '0')}-${String(m[1] || m[4]).padStart(2, '0')}`;
    const year = Number(published.slice(0, 4));
    const day = m[5] ? `${m[5]}-${md}` : `${year}-${md}` >= published ? `${year}-${md}` : `${year + 1}-${md}`;
    // Without a printed year, a month just before the review day is the opening or an earlier leg, not next year's,
    // unless the words before it say the run goes to it.
    if (day >= today && (m[5] || diffDays(day, published) <= 270 || RUNS_TO.test(text.slice(Math.max(0, m.index - 30), m.index)))) return true;
  }
  return false;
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
  if (show.announcedRunWindow && !(show.announcedRunWindow.end < today)) return { none: 'its announced run is not over' };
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
  // The opening is dated by a review of this house: a joint production's other leg can be reviewed earlier.
  const here = reviews.find((r) => namesAnyVenue(show, r.text));
  if (!here) return { none: 'no review names the venue' };
  if (reviews.some((r) => mayStillBeOn(r.text, r.day, today))) return { none: 'a review says it may still be on' };
  return { openingDate: here.day, openingDateSource: FIRST_REVIEW_SOURCE, statusSource: PAST_RUN_STATUS_SOURCE, reviews: reviews.length };
}

/**
 * Close every such row in place.
 * @param {object[]} shows
 * @param {{todayFor: (show: object) => string, readFiles: (id: string) => object[], explainExclusion: Function}} deps
 * @returns {{show: object, reviews: number}[]}
 */
function closeAnnouncedPastRuns(shows, { todayFor, readFiles, explainExclusion }) {
  const changed = [];
  for (const show of shows) {
    if (show.status !== 'announced' || !CATEGORIES.has(show.category)) continue;
    const d = decideAnnouncedPastRun(show, readFiles(show.id), { today: todayFor(show), explainExclusion });
    if (d.none) continue;
    Object.assign(show, { status: 'closed', statusSource: d.statusSource, openingDate: d.openingDate, openingDateSource: d.openingDateSource });
    changed.push({ show, reviews: d.reviews });
  }
  return changed;
}

module.exports = { decideAnnouncedPastRun, closeAnnouncedPastRuns, namesAnyVenue, CATEGORIES };
