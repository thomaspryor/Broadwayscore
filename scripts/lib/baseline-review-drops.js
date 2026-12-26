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
 * A review refiled to another run of the same title is not lost (BRO-9829): on 2026-12-26 My Neighbour
 * Totoro went 25 to 4 because its Barbican notices moved to the new 2022 page. The baseline keeps a short
 * key per review, so only a review seen leaving one run AND now sitting on another is excused. A sibling's
 * own new notices excuse nothing (counts alone would let a revival's opening night hide a wiped page).
 * Shows no longer in shows.json (renamed, retired) are the row's show count to judge, not this one's.
 */
const crypto = require('crypto');
const { normalizeTitle } = require('./title-normalization');

const MIN_LOST = 5;
const MAX_KEPT = 0.5;
const MIN_WIPED = 3; // a show left with none: its score is gone from the page
const MIN_LOST_ANY = 20; // a big show can lose this many and still keep most
const MAX_TOTAL_LOSS = 0.0025; // 145 reviews at 58,000

const KEY_LEN = 4; // base64 characters: 24 bits, only ever compared between runs of one title

/** One review's identity wherever it is filed: its address. */
const reviewKey = (url) => crypto.createHash('sha256').update(String(url).trim().toLowerCase()).digest('base64').slice(0, KEY_LEN);

/**
 * PURE. Every show's review keys run together, for the baseline file. A review with no address gets none, so
 * it is never excused: the same critic can review two runs for one outlet.
 * @returns {Object<string,string>}
 */
function reviewKeysByShow(reviews) {
  const out = {};
  for (const r of reviews) if (r && r.showId && r.url) out[r.showId] = (out[r.showId] || '') + reviewKey(r.url);
  return out;
}

const splitKeys = (joined) => String(joined || '').match(new RegExp(`.{${KEY_LEN}}`, 'g')) || [];

/**
 * PURE. How many of each show's baseline reviews now sit on another run of the same title instead.
 * @param {Array<{id?:string, title?:string}>} shows
 * @param {Array<{showId?:string}>} reviews
 * @param {{perShowReviewKeys?:Object<string,string>}} baseline without keys nothing is excused
 * @returns {Map<string,number>} show id to reviews that moved (absent = none)
 */
function movedToSiblingRuns(shows, reviews, baseline) {
  const moved = new Map();
  const before = baseline && baseline.perShowReviewKeys;
  if (!before) return moved;
  const now = reviewKeysByShow(reviews);
  const runs = new Map();
  for (const s of shows) {
    const title = s && s.id && s.title ? normalizeTitle(s.title) : '';
    if (title) runs.set(title, [...(runs.get(title) || []), s.id]);
  }
  for (const ids of runs.values()) {
    if (ids.length < 2) continue;
    const arrived = new Set();
    for (const id of ids) {
      const had = new Set(splitKeys(before[id]));
      for (const k of splitKeys(now[id])) if (!had.has(k)) arrived.add(k);
    }
    for (const id of ids) {
      const here = new Set(splitKeys(now[id]));
      const n = new Set(splitKeys(before[id]).filter((k) => !here.has(k) && arrived.has(k))).size;
      if (n) moved.set(id, n);
    }
  }
  return moved;
}

/**
 * PURE.
 * @param {Array<{id?:string, title?:string}>} shows
 * @param {Array<{showId?:string}>} reviews
 * @param {{totalReviews?:number, perShowReviews?:Object<string,number>, perShowReviewKeys?:Object<string,string>}} baseline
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
  const moved = movedToSiblingRuns(shows, reviews, baseline);
  const lost = [];
  for (const s of shows) {
    if (!s || !Object.hasOwn(perShow, s.id)) continue;
    const before = perShow[s.id];
    const after = count.get(s.id) || 0;
    const gone = before - after - (moved.get(s.id) || 0);
    if ((gone >= MIN_LOST && gone >= before * (1 - MAX_KEPT)) || (after === 0 && gone >= MIN_WIPED) || gone >= MIN_LOST_ANY) lost.push({ id: s.id, was: before, now: after });
  }
  return { shows: lost.sort((a, b) => (b.was - b.now) - (a.was - a.now)), total };
}

module.exports = { reviewLosses, movedToSiblingRuns, reviewKeysByShow };
