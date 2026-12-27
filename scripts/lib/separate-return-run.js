'use strict';
/**
 * Is a ticket listing a NEW run of a show whose last run already ended?
 *
 * TodayTix keeps one id for a show across runs. When Jaja's African Hair Braiding (closed spring 2026) came
 * back on sale for January 2027, the "wrongly closed" repair reopened the old row and moved its closing date
 * to February 2027, so the site showed one eleven-month run, now playing; discovery then skipped the return
 * because the id was already ours. A listing whose own start is more than RUN_BLOCK_GAP_DAYS after the
 * recorded closing is a separate run: the old row stays closed and the return gets its own row.
 */
const { RUN_BLOCK_GAP_DAYS } = require('./ob-listing-platforms.js');
const { sameHouseVenue } = require('./deduplication.js');
const { foldDiacritics } = require('./title-match.js');
const { sanitizeVenueForWrite } = require('./venue-classification.js');

// A repertory house plays one production for years with gaps between dates; it stays one row.
const REPERTORY_HOUSE = /repertorio espa[nñ]ol/i;

const dayMs = (value) => {
  const m = /^\d{4}-\d{2}-\d{2}/.exec(String(value || ''));
  return m ? Date.parse(m[0]) : NaN;
};

/** The start date a ticket listing or discovery candidate states, or null. */
function listingStartOf(listing) {
  if (!listing) return null;
  return [listing.previewsStartDate, listing.unconfirmedStartDate, listing.openingDate, listing.startDate]
    .filter((d) => Number.isFinite(dayMs(d))).sort((a, b) => dayMs(a) - dayMs(b))[0] || null;
}

const plainVenue = (v) => foldDiacritics(String(v)).toLowerCase().replace(/theater/g, 'theatre').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();

/** Two names of one theatre, one often longer: "92NY Buttenwieser Hall" / "... at The Arnhold Center". */
function sameTheatre(row, venue) {
  const [a, b] = [plainVenue(row.venue), plainVenue(venue)];
  return !a || !b || `${a} `.startsWith(`${b} `) || `${b} `.startsWith(`${a} `) || sameHouseVenue(row, { venue });
}

const venueName = (v) => (v && typeof v === 'object' ? v.name : v) || null;

/**
 * The gap must exceed RUN_BLOCK_GAP_DAYS, unless the listing names another theatre: any start after the
 * closing is then a new run (The Very Hungry Caterpillar Show left Manhattan Movement & Arts Center on
 * 14 June 2026 and opened at DR2 thirteen days later on the same id, and had no page for six months).
 * False when either date is unknown, or when our run has not begun: a later start is then a postponement.
 */
function isSeparateReturnRun(row, listing) {
  if (!row || row.status === 'upcoming' || REPERTORY_HOUSE.test(String(row.venue || ''))) return false;
  const gapDays = (dayMs(listingStartOf(listing)) - dayMs(row.closingDate)) / 864e5;
  if (gapDays > RUN_BLOCK_GAP_DAYS) return true;
  const venue = venueName(listing && listing.venue);
  return gapDays > 0 && !!venue && !!row.venue && !sameTheatre(row, venue);
}

/**
 * The row a listing with this TodayTix id belongs to: a row that has not closed, else the latest one.
 * Null when every row on the id ended before this listing's run and tickets are on sale, so the caller adds a
 * new row. Without tickets the dates may be stale (Burlesque's London return moved to 2027 while TodayTix still
 * said September 2026), so the listing stays with the old row until they are.
 */
function rowForTodayTixListing(rowsOnId, listing) {
  if (listing && listing.todaytixBookable === false) return latestRow(rowsOnId);
  return latestRow((rowsOnId || []).filter((r) => !isSeparateReturnRun(r, listing)));
}

/** A row that has not closed, else the one that closed last (rows with no closing date first). */
function latestRow(list) {
  const rows = [...(list || [])].sort((a, b) => (dayMs(a.closingDate) || 0) - (dayMs(b.closingDate) || 0));
  return rows.filter((r) => r.status !== 'closed').pop() || rows.pop() || null;
}

/**
 * The new dates when a run that has not begun was put back past its whole old run, else null. Sacrilegious was
 * announced for 5 December 2026 to 23 January 2027, then moved to 3 April; our row kept December, turned "open" on
 * the 5th with nothing on stage, and took the May closing as an extension.
 */
function postponedDates(row, listing, today) {
  if (!row || row.status !== 'upcoming' || row.humanCorrectedOpeningDate === true || !row.closingDate) return null;
  const oldStart = row.previewsStartDate || row.openingDate;
  const start = listingStartOf(listing);
  if (!start || !(dayMs(start) > dayMs(row.closingDate)) || !(dayMs(start) > dayMs(today))) return null;
  if (oldStart && dayMs(oldStart) < dayMs(today)) return null; // it may have played
  const end = dayMs(listing.endDate) >= dayMs(start) ? String(listing.endDate).slice(0, 10) : null;
  return { previewsStartDate: String(start).slice(0, 10), closingDate: end };
}

/** The priorRuns entry that links a return's new row to the run before it. The earlier reviews stay with that run. */
function priorRunLink(rowsOnId) {
  const dated = (rowsOnId || []).filter((r) => r.openingDate || r.previewsStartDate);
  const row = latestRow(dated);
  const openingDate = row && (row.openingDate || row.previewsStartDate);
  if (!openingDate) return null; // PriorRun.openingDate is required
  const link = { id: row.id, venue: sanitizeVenueForWrite(row.venue), openingDate, closingDate: row.closingDate, inheritReviews: false };
  if (row.previewsStartDate) link.previewsStartDate = row.previewsStartDate;
  return link;
}

/**
 * The id for a return in the same year as the run before it: that-math-show-off-broadway-2026 becomes
 * that-math-show-return-off-broadway-2026. The year stays last because title matching strips it from there.
 */
function returnRunId(id) {
  return String(id).replace(/((?:-(?:off-broadway|off-west-end|west-end|regional|tour))?-\d{4})$/, '-return$1');
}

module.exports = { isSeparateReturnRun, latestRow, listingStartOf, postponedDates, priorRunLink, returnRunId, rowForTodayTixListing };
