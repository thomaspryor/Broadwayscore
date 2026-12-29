'use strict';
/**
 * header-search-archive.js: which shows the header search finds but ranks last (header-search-extra.json `archive`).
 *  - unscored closed shows, whose pages were dead ends in search (BRO-3628);
 *  - live local shows (BRO-10282). They have pages and city hubs, but a reader who typed "The Interestings" got
 *    nothing and wrote in to say we did not have it. Closed local shows stay out: 1,100 of them would double the file.
 */
const { isLocalOnlyShow } = require('./local-market');

function headerArchiveShows(shows, { visibleIds, isCategoryEnabled }) {
  return shows.filter((show) => {
    if (visibleIds.has(show.id) || show.category === 'tour' || !isCategoryEnabled(show.category)) return false;
    return isLocalOnlyShow(show) ? show.status !== 'closed' : show.status === 'closed';
  });
}

module.exports = { headerArchiveShows };
