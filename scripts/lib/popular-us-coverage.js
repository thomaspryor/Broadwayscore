'use strict';
// BRO-10189: a US run outside New York that many diary readers logged must have a show page.
// Twin of popular-london-coverage.js; "has a page" is the same answer the diary itself uses.
const { buildPageMap, sameBuilding, samePlace, running } = require('./diary-page-map');
const { similarTitle, sameTitle } = require('./popular-london-coverage');

// Fan events, galas and one-off concerts are logged in diaries but are not runs.
const EVENT_TITLE = /\b(in concert|concert|gala|live 20\d\d|reading|miscast|broadwaycon)\b/i;

function popularUsRunsWithoutPage(diaryShows, shows, tours, { minRatings = 10, allow = {}, coveredElsewhere = {} } = {}) {
  const { pageForRow } = buildPageMap({ shows, tours });
  const pages = new Set(shows.map(s => s.id));
  const regional = shows.filter(s => s.category === 'regional');
  return diaryShows
    .filter(d => d.category === 'us-regional' && (d.audienceRatingsCount || 0) >= minRatings && !pages.has(d.id))
    .filter(d => !Object.hasOwn(allow, d.id) && !EVENT_TITLE.test(d.title || ''))
    .filter(d => !(Object.hasOwn(coveredElsewhere, d.id) && pages.has(coveredElsewhere[d.id])))
    .filter(d => !pageForRow(d))
    // The site may use a longer title ("CrazySexyCool: The TLC Musical"): same house, same weeks.
    .filter(d => !regional.some(s => (sameTitle(s.title, d.title) || similarTitle(s.title, d.title))
      && samePlace(s, d) && sameBuilding(s.venue, d.venue, null, d.city) && running(s, Date.parse(d.openingDate), 45, 0)));
}

module.exports = { popularUsRunsWithoutPage };
