/**
 * Grammy Best Musical Theater Album data lookup (BRO-9260). Server and
 * scripts only: it loads data/precursors/grammy-musical-theater-album.json,
 * so keep it out of client components (use scripts/lib/grammy-awards.js,
 * which is pure, there).
 */
const { buildGrammyByShow, withGrammy } = require('./grammy-awards');

let byShow = null;

function grammyByShow() {
  if (!byShow) byShow = buildGrammyByShow(require('../../data/precursors/grammy-musical-theater-album.json').data);
  return byShow;
}

/** Grammy node for a show (cached), or undefined. */
function grammyNodeFor(showId) {
  return grammyByShow()[showId];
}

/**
 * A copy of an awards.json `shows` map with each show's Grammy node merged
 * in, including shows that have no other awards. Anything that hashes or
 * caches per-show awards (mobile-detail-hash.js) sees Grammy edits this way.
 */
function mergeGrammyIntoShows(shows) {
  const out = { ...(shows || {}) };
  for (const [id, node] of Object.entries(grammyByShow())) out[id] = withGrammy(out[id], node);
  return out;
}

module.exports = { grammyNodeFor, mergeGrammyIntoShows };
