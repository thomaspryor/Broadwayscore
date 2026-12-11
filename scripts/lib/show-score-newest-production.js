'use strict';
// BRO-9158: which production of a title counts as "newest" for Show Score
// URL discovery. scrape-show-score-audience.js only lets an OLDER production
// discover its own page once the newest production already has one (so it can
// skip that page). The newest used to be picked across every category, so a
// newer national tour (never discoverable, canDiscoverShowScoreUrl) or a newer
// West End / regional production blocked the Broadway production forever:
// Ain't Too Proud (2019) never got its Show Score page because of
// aint-too-proud-tour-2024. Only productions that can own a Show Score page in
// the same market pool (NYC vs London) can block an older sibling.
const { getShowMarketPool } = require('./venue-classification');

const PAGE_OWNING_CATEGORIES = new Set(['broadway', 'off-broadway', 'west-end', 'off-west-end']);

function titleBase(title) {
  return String(title || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s*\(.*?\)\s*$/, '').trim();
}

function productionGroupKey(show) {
  return `${getShowMarketPool(show)}|${titleBase(show.title)}`;
}

function canBlockOlderProduction(show) {
  return !!show && PAGE_OWNING_CATEGORIES.has(show.category);
}

/** Map group key -> newest page-owning production that has started previews. */
function buildNewestProductionIndex(shows, today) {
  const index = {};
  for (const s of shows || []) {
    if (!canBlockOlderProduction(s)) continue;
    const previewDate = s.previewsStartDate || s.openingDate;
    if (previewDate && previewDate > today) continue; // future shows have no audience data
    const key = productionGroupKey(s);
    const existing = index[key];
    if (!existing || (s.openingDate || '') > (existing.openingDate || '')) index[key] = s;
  }
  return index;
}

/** The production that blocks `show` (null when `show` is itself the newest). */
// Tours/regionals never own a Show Score page themselves, so they are never
// treated as an "older" sibling either (keeps their pre-BRO-9158 behavior: no
// duplicate-URL removal in processShow, regionals discover freely; the
// findConflictingShowId check still stops them taking another show's page).
function newestSiblingOf(show, index) {
  if (!canBlockOlderProduction(show)) return null;
  const newest = index[productionGroupKey(show)];
  if (!newest || newest.id === show.id) return null;
  return newest;
}

module.exports = { titleBase, productionGroupKey, canBlockOlderProduction, buildNewestProductionIndex, newestSiblingOf };
