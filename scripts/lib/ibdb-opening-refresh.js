'use strict';
/**
 * BRO-8188: keep an IBDB-sourced opening date in step with IBDB when the opening moves.
 *
 * It's a Wonderful Life: A Live Radio Play (2026) took openingDate 2026-11-18 from IBDB. The press night was then
 * moved to 2026-11-23 and IBDB updated, but enrich-ibdb-dates.js only ever filled MISSING dates (and its weekly run
 * filtered out shows whose dates were all set), so the stored date stayed 11-18. Every press-night path keys off
 * openingDate: the lane, poller and watchdog ran on the 18th, stood down, and the real night's reviews arrived
 * only by hand.
 *
 * Which stored dates IBDB may replace: an IBDB date (Broadway; IBDB is the Broadway authority) or any source the
 * shared rule calls unconfirmed (isUnconfirmedDateSource: fallbacks, listings, null). Playbill, playbill-manual,
 * review-derived press nights and human corrections outrank it and are left alone; a disagreement there stays a
 * reported discrepancy. Runs daily from update-show-status.yml, before statuses are set.
 *
 * Two pure pieces, used by enrich-ibdb-dates.js:
 *   selectNearOpeningShows  which Broadway shows a daily near-opening pass looks at
 *   decideOpeningRefresh    whether IBDB's opening date replaces the stored one
 */

const DAY_MS = 24 * 60 * 60 * 1000;
// Every dated Broadway show still to open. It was 45 days until BRO-10182: Small Mouth Sounds moved its previews
// and opening up a week while 79 days out, and the page would have shown the old dates for another month while
// tickets were on sale. The whole list is about 20 shows, one page each.
const NEAR_BEFORE_DAYS = 270;
const NEAR_AFTER_DAYS = 14;    // a stored press night up to 14 days past may have been a postponed one
const MAX_SHIFT_DAYS = 60;     // single-source cap, same as discovery-reconcile.js RECONCILE_MAX_SHIFT_DAYS: a bigger
                               // jump from IBDB alone is more likely a parse error or another production
const MAX_PREVIEWS_SHIFT_DAYS = 30;
const WINDOW_REASON = `not within ${NEAR_AFTER_DAYS} days past / ${NEAR_BEFORE_DAYS} days ahead of press night`;
const { isUnconfirmedDateSource } = require('./date-source-confidence');
const { REVIEW_WAVE_SOURCES } = require('./uk-regional-opening-date');
const ACTIVE_STATUSES = new Set(['announced', 'upcoming', 'previews', 'open']);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function dayMs(iso) {
  if (typeof iso !== 'string' || !ISO_DAY.test(iso)) return NaN;
  return Date.parse(`${iso}T12:00:00Z`);
}

/**
 * Broadway shows whose stored press night is within [now - 14d, now + 270d], or that have no opening date but
 * previews within that window. These are the shows a moved opening would hurt, and few enough to check daily.
 */
function selectNearOpeningShows(shows, nowMs, { beforeDays = NEAR_BEFORE_DAYS, afterDays = NEAR_AFTER_DAYS } = {}) {
  if (!Array.isArray(shows)) return [];
  return shows.filter((s) => {
    if (!s || !ACTIVE_STATUSES.has(s.status || 'open')) return false;
    if ((s.category || 'broadway') !== 'broadway') return false;
    const anchor = dayMs(s.openingDate) || dayMs(s.previewsStartDate);
    if (!Number.isFinite(anchor)) return false;
    return anchor >= nowMs - afterDays * DAY_MS && anchor <= nowMs + beforeDays * DAY_MS;
  });
}

/**
 * @returns {{refresh: boolean, reason: string}}
 */
function decideOpeningRefresh(show, ibdbOpeningDate, nowMs, { afterDays = NEAR_AFTER_DAYS } = {}) {
  const no = (reason) => ({ refresh: false, reason });
  if (!show || !show.openingDate) return no('no stored opening date (the fill-missing path owns it)');
  // Only shows still to open or just opened: history stays put.
  if (selectNearOpeningShows([show], nowMs, { afterDays }).length === 0) return no(WINDOW_REASON);
  const ibdbMs = dayMs(ibdbOpeningDate);
  const storedMs = dayMs(show.openingDate);
  if (!Number.isFinite(ibdbMs) || !Number.isFinite(storedMs)) return no('a date is not YYYY-MM-DD');
  if (ibdbOpeningDate === show.openingDate) return no('IBDB agrees');
  if (show.humanCorrectedOpeningDate) return no('a person corrected this date');
  const fromIbdb = show.openingDateSource === 'ibdb' && (show.category || 'broadway') === 'broadway';
  // A Broadway press wave has already happened: it beats a schedule (busiest day = the night on 354 of 373, BRO-10192).
  if (!fromIbdb && (REVIEW_WAVE_SOURCES.has(show.openingDateSource) || !isUnconfirmedDateSource(show))) return no(`openingDateSource ${show.openingDateSource} outranks IBDB`);
  if (Math.abs(ibdbMs - storedMs) > MAX_SHIFT_DAYS * DAY_MS) return no(`IBDB date ${ibdbOpeningDate} is over ${MAX_SHIFT_DAYS} days from ${show.openingDate}: another production`);
  const previewsMs = dayMs(show.previewsStartDate);
  if (Number.isFinite(previewsMs) && ibdbMs < previewsMs) return no(`IBDB date ${ibdbOpeningDate} is before previews ${show.previewsStartDate}`);
  if (nowMs > Math.max(ibdbMs, storedMs) + afterDays * DAY_MS) return no('both dates are more than 14 days past: history, not a moved opening');
  return { refresh: true, reason: `IBDB moved the opening ${show.openingDate} -> ${ibdbOpeningDate}` };
}

/**
 * Same rule for the first preview (BRO-7275). Inter Alia's first preview moved from
 * November 10 to 11 on the day; IBDB and Playbill changed, the stored date did not,
 * because this pass only ever moved openingDate.
 *
 * previewsStartDate has no source stamp, so three things must hold before IBDB may move
 * it: nobody corrected this show's dates by hand, the stored first preview has not
 * happened yet, and IBDB is not behind us (it agrees on the opening and its preview is
 * later, or it moved the opening too and we are taking that move). Anything else is left to the opening-date audit's card.
 * @returns {{refresh: boolean, reason: string}}
 */
function decidePreviewsRefresh(show, { previewsStartDate: ibdbPreviewsDate, openingDate: ibdbOpeningDate }, nowMs) {
  const no = (reason) => ({ refresh: false, reason });
  if (!show || !show.previewsStartDate) return no('no stored first preview (the fill-missing path owns it)');
  if (selectNearOpeningShows([show], nowMs).length === 0) return no(WINDOW_REASON);
  const ibdbMs = dayMs(ibdbPreviewsDate);
  const storedMs = dayMs(show.previewsStartDate);
  if (!Number.isFinite(ibdbMs) || !Number.isFinite(storedMs)) return no('a date is not YYYY-MM-DD');
  if (ibdbMs === storedMs) return no('IBDB agrees');
  if (show.humanCorrectedPreviewsStartDate || show.humanCorrectedOpeningDate) return no('a person corrected this show\'s dates');
  // New York's calendar day: a postponement on the day itself still counts as not yet played.
  const todayNy = new Date(nowMs).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  if (show.previewsStartDate < todayNy) return no(`the first preview ${show.previewsStartDate} has already happened`);
  if (show.openingDate && ibdbOpeningDate !== show.openingDate) {
    // The whole run moved (BRO-10182): the opening follows IBDB in this same pass and the first preview moved the
    // same way, so both come from one reading of one page. Otherwise one of us is behind.
    const opening = decideOpeningRefresh(show, ibdbOpeningDate, nowMs);
    const sameWay = Math.sign(ibdbMs - storedMs) === Math.sign(dayMs(ibdbOpeningDate) - dayMs(show.openingDate));
    if (!opening.refresh || !sameWay) return no(`IBDB's opening ${ibdbOpeningDate || '(none)'} is not ours (${show.openingDate}): one of us is behind`);
  } else if (ibdbMs < storedMs) {
    // Later only. There is no source stamp on this field, and an earlier IBDB date is
    // usually IBDB lagging a postponement we already took from press (Downstate, BRO-5556).
    return no(`IBDB date ${ibdbPreviewsDate} is earlier than ${show.previewsStartDate}: IBDB may not have caught up`);
  }
  if (Math.abs(ibdbMs - storedMs) > MAX_PREVIEWS_SHIFT_DAYS * DAY_MS) return no(`IBDB date ${ibdbPreviewsDate} is over ${MAX_PREVIEWS_SHIFT_DAYS} days from ${show.previewsStartDate}: check by hand`);
  const newOpening = ibdbOpeningDate || show.openingDate;
  if (dayMs(newOpening) <= ibdbMs) return no(`IBDB date ${ibdbPreviewsDate} is not before the opening ${newOpening}`);
  return { refresh: true, reason: `IBDB moved the first preview ${show.previewsStartDate} -> ${ibdbPreviewsDate}` };
}

module.exports = { selectNearOpeningShows, decideOpeningRefresh, decidePreviewsRefresh, NEAR_BEFORE_DAYS, NEAR_AFTER_DAYS, MAX_SHIFT_DAYS };
