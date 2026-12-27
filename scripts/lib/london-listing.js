// London archive membership, the script-side mirror of belongsOnWestEndListing()
// and belongsOnOffWestEndHub() in src/lib/genre.ts. Opera (ENO, Royal Opera
// House) is never West End or Off-West End theatre: it has its own section and
// /opera, as Met opera is kept off Off-Broadway (scripts/lib/off-broadway-listing.js).
// The West End archive also carries closed comedy, dance and events, so search finds
// them; WestEndPageClient keeps them out of the plays and musicals list (BRO-9731).

function isLondonCategory(category) {
  return category === 'west-end' || category === 'off-west-end';
}

/** @param {{ category?: string, type?: string, genre?: string|null }} show */
function belongsOnWestEndArchive(show) {
  return show.type !== 'opera' && isLondonCategory(show.category);
}

/** @param {{ category?: string, type?: string, genre?: string|null }} show */
function belongsOnOffWestEndArchive(show) {
  return show.type !== 'opera' && show.category === 'off-west-end';
}

module.exports = { belongsOnWestEndArchive, belongsOnOffWestEndArchive, isLondonCategory };
