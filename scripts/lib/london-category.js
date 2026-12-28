'use strict';
// BRO-9069: the London category validate-data.js settles a row on. validateVenueCategory()
// rewrites category from the venue on every CI run but never the id, so a row
// added as "west-end" at an off-West-End venue (cirque-alice-west-end-2026, Royal Festival
// Hall, Dec 20) flipped to off-west-end and turned show-id-market-suffix.test.mjs red on
// main. add-show-action.js asks this same function at write time so the id is minted for
// the category the row will actually end up with.
const { isLondonMarket, isWestEndVenue, isOffWestEndVenue } = require('./venue-classification');

/** { category, reason, held? } validate-data would leave on this row; reason is null when unchanged. held names the
 * category the row moves to once it has a closingDate. */
function settledLondonCategory(show) {
  const current = show && show.category;
  if (!show) return { category: current, reason: null };
  // The venue alone decides (owner, 2026-12-21, BRO-9727): comedy, dance or magic in a West End
  // theatre is West End. Genre only picks the page section (src/lib/genre.ts), never the market.
  if (!show.venue || show.venue === 'TBA' || !isLondonMarket(current)) return { category: current, reason: null };
  // A closed West End row must carry a closingDate (validate-data.js, BRO-4883). validate-data settles the
  // category after that check, so moving an undated closed row lands it and fails every later run on main
  // (Liberace & Liza, Dec 21-23). Hold the stored move until the date is known (validate-data
  // warns meanwhile). heal-shows.js still moves it in the build, so the site ranks and dedups it as West End.
  if (current === 'off-west-end' && isWestEndVenue(show.venue) && show.status === 'closed' && !show.closingDate) {
    return { category: current, reason: null, held: 'west-end' };
  }
  if (current === 'off-west-end' && isWestEndVenue(show.venue)) return { category: 'west-end', reason: `venue: "${show.venue}"` };
  if (current === 'west-end' && isOffWestEndVenue(show.venue)) return { category: 'off-west-end', reason: `venue: "${show.venue}"` };
  return { category: current, reason: null };
}

module.exports = { settledLondonCategory };
