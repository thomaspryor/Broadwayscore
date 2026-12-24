'use strict';
/**
 * baseline-review-drops.js: did the site lose reviews a visitor would miss? (BRO-9840)
 *
 * "Sync: baseline drift" used to compare the two TOTALS, so it told the owner "the site is showing
 * fewer reviews" for 57,901 against 57,904. Every day 3 to 150 reviews leave on purpose (merged twins,
 * notices of another production); the total only dips when few new ones arrive the same day. Each
 * review alarm it raised from 2026-11-22 to 12-23 was that (1, 4, 1 and 3 reviews). The total also HID real losses:
 * pride-bridge-theatre went from 25 reviews to 6 on 2026-11-25 on a day the total rose.
 *
 * So the check is per show, plus a floor on the total for a loss spread thin across many shows.
 * Shows no longer in shows.json (renamed, retired) are the row's show count to judge, not this one's.
 */
const MIN_LOST = 5;
const MAX_KEPT = 0.5;
const MIN_WIPED = 3; // a show left with none: its score is gone from the page
const MIN_LOST_ANY = 20; // a big show can lose this many and still keep most
const MAX_TOTAL_LOSS = 0.0025; // 145 reviews at 58,000

/**
 * PURE.
 * @param {Array<{id?:string}>} shows
 * @param {Array<{showId?:string}>} reviews
 * @param {{totalReviews?:number, perShowReviews?:Object<string,number>}} baseline
 * @returns {{shows: Array<{id:string, was:number, now:number}>, total: {was:number, now:number}|null}}
 */
function reviewLosses(shows, reviews, baseline) {
  const now = reviews.length;
  const was = Number(baseline && baseline.totalReviews) || 0;
  const perShow = baseline && baseline.perShowReviews;
  // A baseline with no per-show counts cannot say which show lost them: any drop of the total counts.
  const known = !!perShow && Object.keys(perShow).length > 0;
  const total = now < was * (known ? 1 - MAX_TOTAL_LOSS : 1) ? { was, now } : null;
  if (!known) return { shows: [], total };
  const count = new Map();
  for (const r of reviews) if (r && r.showId) count.set(r.showId, (count.get(r.showId) || 0) + 1);
  const lost = [];
  for (const s of shows) {
    if (!s || !Object.hasOwn(perShow, s.id)) continue;
    const before = perShow[s.id];
    const after = count.get(s.id) || 0;
    const gone = before - after;
    if ((gone >= MIN_LOST && after <= before * MAX_KEPT) || (after === 0 && gone >= MIN_WIPED) || gone >= MIN_LOST_ANY) lost.push({ id: s.id, was: before, now: after });
  }
  return { shows: lost.sort((a, b) => (b.was - b.now) - (a.was - a.now)), total };
}

module.exports = { reviewLosses };
