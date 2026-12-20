'use strict';
// BRO-9069: the London category validate-data.js settles a row on. validateVenueCategory()
// rewrites category from the venue (and genre) on every CI run but never the id, so a row
// added as "west-end" at an off-West-End venue (cirque-alice-west-end-2026, Royal Festival
// Hall, Dec 20) flipped to off-west-end and turned show-id-market-suffix.test.mjs red on
// main. add-show-action.js asks this same function at write time so the id is minted for
// the category the row will actually end up with.
const { isNonTheatricalGenre, applyGenreCategoryOverride } = require('./genre-classification');
const { isLondonMarket, isWestEndVenue, isOffWestEndVenue } = require('./venue-classification');

/** { category, reason } validate-data would leave on this row; reason is null when unchanged. */
function settledLondonCategory(show) {
  const current = show && show.category;
  if (!show) return { category: current, reason: null };
  // Genre overrides venue: dance/circus/etc at a West End house still belongs off-West-End.
  if (isNonTheatricalGenre(show.genre)) {
    const fixed = applyGenreCategoryOverride(current, show.genre);
    return { category: fixed, reason: fixed !== current ? `genre: ${show.genre} overrides venue` : null };
  }
  if (!show.venue || show.venue === 'TBA' || !isLondonMarket(current)) return { category: current, reason: null };
  if (current === 'off-west-end' && isWestEndVenue(show.venue)) return { category: 'west-end', reason: `venue: "${show.venue}"` };
  if (current === 'west-end' && isOffWestEndVenue(show.venue)) return { category: 'off-west-end', reason: `venue: "${show.venue}"` };
  return { category: current, reason: null };
}

module.exports = { settledLondonCategory };
