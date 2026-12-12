/**
 * Grammy Best Musical Theater Album data lookup (BRO-9260). Server and
 * scripts only: it loads data/precursors/grammy-musical-theater-album.json,
 * so keep it out of client components (use scripts/lib/grammy-awards.js,
 * which is pure, there).
 */
const { buildGrammyByShow } = require('./grammy-awards');

let byShow = null;

/** Grammy node for a show (cached), or undefined. */
function grammyNodeFor(showId) {
  if (!byShow) byShow = buildGrammyByShow(require('../../data/precursors/grammy-musical-theater-album.json').data);
  return byShow[showId];
}

module.exports = { grammyNodeFor };
