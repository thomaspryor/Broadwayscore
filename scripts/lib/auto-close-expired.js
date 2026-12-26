/**
 * Pure decision logic for auto-close-expired-shows.js (BRO-5071).
 * Closing dates are calendar dates in the show's market timezone
 * (ET for Broadway/OB, London for WE/OWE); UTC comparison can close a day early.
 */
const { isUkRegionalVenue, isAuRegionalVenue } = require('./market-label');

function getMarketDate(category, now = new Date(), venue) {
  // BRO-8389: an Australian regional run's calendar day is Sydney's, ~15h ahead of New York.
  const tz = (category === 'west-end' || category === 'off-west-end')
    ? 'Europe/London'
    : (category === 'regional' && venue && isAuRegionalVenue(venue)) ? 'Australia/Sydney'
    : 'America/New_York';
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now);
}

// BRO-6725: UK regional rows seeded from a Guardian review/census have an opening date but
// almost never a closing date, so the closingDate rule below never fired and stale runs sat
// in "On Stage Now". With no closingDate, close once the run is older than this window.
// Most UK regional runs are 2-8 weeks and repertory seasons run longer, so 90 days; a sourced closingDate always wins over this guess.
const UK_REGIONAL_NO_CLOSE_DAYS = 90;

// BRO-7976: US regional rows (BWW local reviews, city hubs) have the same hole. A row flagged
// closingDateSource 'estimated' already drops out of "Now playing" on the site after the assumed
// run (src/lib/city-hub.ts, ESTIMATED_RUN_DAYS) but its status stayed 'open' forever, so the app,
// show pages and the freshness alert kept treating runs that ended in October as running and
// chased ticket links for them. Close those on the same 42-day rule the site uses. Rows with no
// source at all are left alone (the site treats them as unknown, not estimated), and UK/AU rows
// keep their own 90-day rule. harvest-hub-run-dates.js keeps re-reading an estimate-closed row for
// 21 days, and reopens it if a later end turns up.
const { ESTIMATED_RUN_DAYS } = require('./run-end-from-text');

function isStaleUkRegionalRun(show, today) {
  if (show.category !== 'regional' || show.closingDate || !show.openingDate) return false;
  if (!isUkRegionalVenue(show.venue) && !isAuRegionalVenue(show.venue)) return false;
  const age = (Date.parse(today) - Date.parse(show.openingDate)) / 86400000;
  return age > UK_REGIONAL_NO_CLOSE_DAYS;
}

/** UK/AU regional: the 90-day rule. Elsewhere: only rows flagged 'estimated', after ESTIMATED_RUN_DAYS (site parity). */
function isStaleRegionalRun(show, today) {
  if (show.category !== 'regional' || show.closingDate || !show.openingDate) return false;
  if (isUkRegionalVenue(show.venue) || isAuRegionalVenue(show.venue)) return isStaleUkRegionalRun(show, today);
  if (show.closingDateSource !== 'estimated') return false;
  const age = (Date.parse(today) - Date.parse(show.openingDate)) / 86400000;
  return age > ESTIMATED_RUN_DAYS;
}

/** Returns [{id, closingDate, market}] for open (or previews, BRO-5489) shows past closingDate; mutates status only when apply=true. */
function closeExpiredShows(shows, { apply = false, now = new Date() } = {}) {
  const closedList = [];
  for (const show of Object.values(shows)) {
    const today = getMarketDate(show.category, now, show.venue);
    const expired = show.closingDate && show.closingDate < today;
    // BRO-5489: a run that ends inside previews (a two-night engagement, a run
    // cancelled before press night) has no openingDate, so it never became 'open'
    // and sat in 'previews' past its closingDate: Buffy Revamped (Lyric, closed
    // 2026-10-19) and four more on 2026-11-03, each still read as an in-window
    // show by the opening-window review-gap alert. A sourced closingDate closes it.
    const active = show.status === 'open' || (show.status === 'previews' && expired);
    if (active && (expired || isStaleRegionalRun(show, today))) {
      closedList.push({ id: show.id, closingDate: show.closingDate || null, market: show.market || 'broadway' });
      if (apply) {
        show.status = 'closed';
        delete show._staleMissingSince; // same bookkeeping as update-show-status.js close path
      }
    }
  }
  return closedList;
}

module.exports = { getMarketDate, closeExpiredShows, isStaleUkRegionalRun, isStaleRegionalRun, UK_REGIONAL_NO_CLOSE_DAYS };
