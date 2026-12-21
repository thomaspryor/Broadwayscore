// opening-gaps.mjs: openings the show data has not caught up with yet (BRO-9727).
//
// 2026-12-14 West End issue: it told readers the week had no West End opening
// while English National Ballet's Nutcracker had opened at the Coliseum on
// 2026-12-17 with 13 reviews. update-show-status.js holds a review-derived
// openingDate back for 3 days (so it can never trigger an opening-night
// broadcast), so anything that opens Thursday to Sunday was still undated when
// the Sunday draft was built, and the roundup skipped it.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { openingDateFixForOpenShow } = require('../lib/opening-signal.js');
const { isNonTheatricalGenre } = require('../lib/genre-classification.js');
const { isWestEndVenue } = require('../lib/venue-classification.js');

/**
 * Fill a missing openingDate, in memory only, from the show's own press wave.
 * Same rule as update-show-status Check 2f, minus the broadcast hold.
 * @returns {Array<{id:string, date:string, outlets:number}>} what was filled
 */
export function fillOpeningDatesFromReviews(shows, reviews, asOf) {
  const undated = new Map((shows || []).filter(s => s && s.status === 'open' && !s.openingDate && s.previewsStartDate).map(s => [s.id, s]));
  if (!undated.size) return [];
  const items = new Map();
  for (const r of reviews || []) {
    if (!r || !undated.has(r.showId) || r.wrongProduction || r.wrongShow) continue;
    const date = /^\d{4}-\d{2}-\d{2}/.test(r.publishDate || '') ? r.publishDate.slice(0, 10) : null;
    const outlet = r.outletId || r.outlet;
    if (!date || !outlet) continue;
    if (!items.has(r.showId)) items.set(r.showId, []);
    items.get(r.showId).push({ date, outlet: String(outlet).toLowerCase() });
  }
  const filled = [];
  for (const [id, s] of undated) {
    const fix = openingDateFixForOpenShow(s, items.get(id) || [], d => d <= asOf);
    if (!fix) continue;
    s.openingDate = fix.date;
    s.openingDateSource = 'review-derived-press-night';
    filled.push({ id, date: fix.date, outlets: fix.outlets });
  }
  return filled;
}

/**
 * The market an email label should name. The site files stand-up, dance and
 * magic on the Off West End page even in a West End theatre (src/lib/genre.ts),
 * but a reader knows the Theatre Royal Haymarket is the West End. Labels only:
 * score thresholds and tiers keep using show.category.
 */
export function emailMarket(show) {
  if (!show) return undefined;
  if (show.category === 'off-west-end' && isNonTheatricalGenre(show.genre) && isWestEndVenue(show.venue)) return 'west-end';
  return show.category;
}
