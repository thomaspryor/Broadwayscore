// opening-gaps.mjs: openings the show data has not caught up with yet (BRO-9727).
//
// 2026-12-14 West End issue: it told readers the week had no West End opening
// while English National Ballet's Nutcracker had opened at the Coliseum on
// 2026-12-17 with 13 reviews. update-show-status.js then held review-derived
// dates back for 3 days. That hold is gone, but reviews can still land between
// its run and the draft, so the roundup reads the press wave itself too.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { openingDateFixForOpenShow, dayOutletsFromDiscoveredReviews } = require('../lib/opening-signal.js');

/**
 * Fill a missing openingDate, in memory only, from the show's own press wave.
 * Same rule as update-show-status Check 2f.
 * @returns {Array<{id:string, date:string, outlets:number}>} what was filled
 */
export function fillOpeningDatesFromReviews(shows, reviews, asOf) {
  const undated = new Map((shows || []).filter(s => s && s.status === 'open' && !s.openingDate && s.previewsStartDate).map(s => [s.id, s]));
  if (!undated.size) return [];
  const byShow = new Map();
  for (const r of reviews || []) {
    if (!r || !undated.has(r.showId)) continue;
    if (!byShow.has(r.showId)) byShow.set(r.showId, []);
    byShow.get(r.showId).push(r);
  }
  const filled = [];
  for (const [id, s] of undated) {
    const fix = openingDateFixForOpenShow(s, dayOutletsFromDiscoveredReviews(byShow.get(id), s), d => d <= asOf);
    if (!fix) continue;
    s.openingDate = fix.date;
    s.openingDateSource = 'review-derived-press-night';
    filled.push({ id, date: fix.date, outlets: fix.outlets });
  }
  return filled;
}
