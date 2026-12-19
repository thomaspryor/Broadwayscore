'use strict';
// BRO-9158: which production of a title counts as "newest" for Show Score.
// scrape-show-score-audience.js (discovery + duplicate cleanup) and
// merge-show-score-shards.js (bulk merge) only let an OLDER production keep a
// Show Score page once the newest production has a different one. The newest
// used to be picked across every category, so a newer national tour (never
// discoverable, see canDiscoverShowScoreUrl) or a newer West End production
// blocked a New York production forever: Ain't Too Proud (2019) never got its
// page because of aint-too-proud-tour-2024 and aint-too-proud-west-end-2023.
//
// Rule (deliberately asymmetric):
//  - A Broadway / Off-Broadway production (Show Score is a New York site) is
//    compared only with other Broadway / Off-Broadway productions of the title.
//  - Everything else (West End, Off-West End, tours, regionals) keeps the old
//    conservative rule: compared with the newest page-owning production of the
//    title in any market, so it still waits for that page and still loses a
//    page it shares with it (BRO-4876: tours must not take the parent's score).
// Tours and regionals never count as the newest: they own no page of their own.
const { getShowMarketPool, isBroadwayCategory, isOffBroadwayCategory } = require('./venue-classification');

const PAGE_OWNING_CATEGORIES = new Set(['broadway', 'off-broadway', 'west-end', 'off-west-end']);

function titleBase(title) {
  return String(title || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s*\(.*?\)\s*$/, '').trim();
}

function canOwnShowScorePage(show) {
  return !!show && PAGE_OWNING_CATEGORIES.has(show.category);
}

function isNycPageOwner(show) {
  return canOwnShowScorePage(show) && getShowMarketPool(show) === 'nyc';
}

function keep(map, key, s) {
  const existing = map[key];
  if (!existing || (s.openingDate || '') > (existing.openingDate || '')) map[key] = s;
}

/**
 * Index of the newest page-owning productions per title.
 * @param {object[]} shows
 * @param {string} [today] YYYY-MM-DD; productions whose previews start after it are ignored.
 */
function buildNewestProductionIndex(shows, today) {
  const index = { nyc: {}, any: {} };
  for (const s of shows || []) {
    if (!s || !canOwnShowScorePage(s)) continue;
    const previewDate = s.previewsStartDate || s.openingDate;
    if (today && previewDate && previewDate > today) continue; // no audience data yet
    const key = titleBase(s.title);
    keep(index.any, key, s);
    if (isNycPageOwner(s)) keep(index.nyc, key, s);
  }
  return index;
}

/** The newer production that `show` must defer to, or null when `show` is the newest. */
function newestSiblingOf(show, index) {
  if (!show) return null;
  const pool = isNycPageOwner(show) ? index.nyc : index.any;
  const newest = pool[titleBase(show.title)];
  if (!newest || newest.id === show.id) return null;
  return newest;
}

/**
 * BRO-9224: may an older production look for its own Show Score page before
 * the newest production has a cached one? Normally no: discovery needs the
 * newest's URL so it can be sure it found a DIFFERENT page. But a Broadway
 * production can only ever match a /broadway-shows/ page (search, slug guesses
 * and isValidShowScorePage all refuse other sections), so a newer OFF-Broadway
 * production cannot share its page. Matilda The Musical (Broadway 2013) was
 * blocked forever by a 2026 Theatre Row run that has no cached page.
 * Only that direction: an older Off-Broadway show's guesses are not fenced off
 * from Broadway pages the same way, so it keeps waiting.
 */
function mayDiscoverBeforeNewest(show, newest, allShows, today = new Date().toISOString().slice(0, 10)) {
  if (!show || !newest || newest.id === show.id) return false;
  if (!(isBroadwayCategory(show) && isOffBroadwayCategory(newest)
    && isNycPageOwner(show) && isNycPageOwner(newest))) return false;
  // Still wait behind a newer BROADWAY production of the title: it owns the one
  // /broadway-shows/ page (Medea 1982/1994/2002 must not race for it).
  if (!Array.isArray(allShows)) return false;
  const key = titleBase(show.title);
  const mine = show.openingDate || '';
  // Same date eligibility as buildNewestProductionIndex: an announced revival
  // whose previews have not started owns no page yet.
  return !allShows.some((o) => o && o.id !== show.id && isBroadwayCategory(o)
    && titleBase(o.title) === key && (o.openingDate || '') > mine
    && !((o.previewsStartDate || o.openingDate) > today));
}

module.exports = { titleBase, canOwnShowScorePage, buildNewestProductionIndex, newestSiblingOf, mayDiscoverBeforeNewest };
