'use strict';
/**
 * baseline-review-drops.js: did the site lose reviews a visitor would miss? (BRO-9840)
 *
 * "Sync: baseline drift" used to compare the two TOTALS, so it told the owner "the site is showing
 * fewer reviews" for 57,901 against 57,904. Every day 3 to 150 reviews leave on purpose (merged twins,
 * notices of another production); the total only dips when few new ones arrive the same day. Each
 * review alarm it raised from 2026-11-22 to 12-23 was that (1, 4, 1 and 3 reviews). A total can also hide a real
 * loss, on a day when enough new reviews arrive elsewhere.
 *
 * So the check is per show, plus a floor on the total for a loss spread thin across many shows.
 * A review that left one run and is shown on another run of the same production is not lost (BRO-9829, BRO-9844).
 * Runs are matched by title or by the show's own link ("Pride - Bridge Theatre" lists "Pride" in priorRuns).
 * Two ways it happens: it was refiled (Totoro, 25 to 4 on 2026-12-26, its Barbican notices moved to the new
 * 2022 page), or it was on both runs and the copy on the wrong one was removed (four Met operas on 2026-11-02,
 * pride-bridge-theatre 25 to 6 on 11-25, two regional Wonderful Life pages on 12-15). The baseline keeps a short
 * key per review, so this follows the review itself: a sibling's own notices excuse nothing (counts alone
 * would let a revival's opening night hide a wiped page). Cost, measured 2026-12-27: 11 of 7,416 shows share so
 * many reviews with another run that a full wipe would not fire; those reviews still show on the other run.
 * A review an approved fix plan hid, deleted or moved is not lost either, review by review
 * (planned-review-removals.js): both shows the 2026-12-28 alarm named had been cleaned up the day before. Nor is one
 * whose own file says a card or a vote of two models took it off (BRO-9844). The floor on the total excuses none of
 * these, so decisions that go wrong in bulk still fire.
 * Shows no longer in shows.json (renamed, retired) are the row's show count to judge, not this one's.
 */
const { normalizeTitle } = require('./title-normalization');
const { reviewKey, reviewAddress, KEY_LEN } = require('./review-key');

const MIN_LOST = 5;
const MAX_KEPT = 0.5;
const MIN_WIPED = 3; // a show left with none: its score is gone from the page
const MIN_LOST_ANY = 20; // a big show can lose this many and still keep most
const MAX_TOTAL_LOSS = 0.0025; // 145 reviews at 58,000

/**
 * PURE. Every show's review keys run together, for the baseline file. A review with no web address
 * is keyed by its show, outlet and critic (reviewAddress), so only a fix plan on this very show can excuse it: the same
 * critic can review two runs for one outlet.
 * @returns {Object<string,string>}
 */
function reviewKeysByShow(reviews) {
  const out = {};
  for (const r of reviews) {
    const address = r && r.showId ? reviewAddress(r) : '';
    if (address) out[r.showId] = (out[r.showId] || '') + reviewKey(address);
  }
  return out;
}

const splitKeys = (joined) => String(joined || '').match(new RegExp(`.{${KEY_LEN}}`, 'g')) || [];

/** PURE. Show id to the ids of its other runs: the same title, or linked by either show's own record. */
function otherRuns(shows) {
  const others = new Map();
  const link = (a, b) => {
    if (!a || !b || a === b) return;
    for (const [x, y] of [[a, b], [b, a]]) others.set(x, (others.get(x) || new Set()).add(y));
  };
  const byTitle = new Map();
  for (const s of shows) {
    if (!s || !s.id) continue;
    const title = s.title ? normalizeTitle(s.title) : '';
    if (title) {
      const same = byTitle.get(title) || [];
      for (const id of same) link(s.id, id);
      byTitle.set(title, [...same, s.id]);
    }
    for (const p of Array.isArray(s.priorRuns) ? s.priorRuns : []) link(s.id, p && p.id);
    link(s.id, s.transferOf);
    link(s.id, s.transferredTo);
  }
  return others;
}

/**
 * PURE. How many of each show's baseline reviews left it and are accounted for: on another run of the same
 * production now, whether they arrived there since or were already there; or taken off by a fix plan. A review a
 * plan moved counts only while the page it went to shows it, or a plan hid it there too.
 * @param {Array<{id?:string, title?:string, priorRuns?:Array<{id?:string}>, transferOf?:string, transferredTo?:string}>} shows
 * @param {Array<{showId?:string}>} reviews
 * @param {{perShowReviewKeys?:Object<string,string>}} baseline without keys nothing is excused
 * @param {{hidden: Map<string,Set<string>>, moved: Map<string,Set<string>>, onFile?: (show:string, key:string) => boolean|undefined}} [planned] from planned-review-removals.js
 * @returns {Map<string,number>} show id to accounted reviews (absent = none)
 */
function accountedReviews(shows, reviews, baseline, planned = { hidden: new Map(), moved: new Map() }) {
  const accounted = new Map();
  const before = baseline && baseline.perShowReviewKeys;
  if (!before) return accounted;
  const now = reviewKeysByShow(reviews);
  const here = new Map();
  for (const s of shows) if (s && s.id) here.set(s.id, new Set(splitKeys(now[s.id])));
  const others = otherRuns(shows);
  const earlier = new Map(shows.map((s) => [s && s.id, (s && Array.isArray(s.priorRuns) ? s.priorRuns : []).map((p) => p && p.id).filter(Boolean)]));
  for (const [id, keys] of here) {
    const siblings = [...(others.get(id) || [])].filter((o) => here.has(o));
    // A returning show also lists its earlier run's reviews, whose files stay with that run (prior-run-sibling.js).
    const filedUnder = [id, ...(earlier.get(id) || [])];
    // The show's own copy speaks first; the earlier run's only when the show has none.
    const decided = (k) => !!planned.onFile && filedUnder.map((f) => planned.onFile(f, k)).find((v) => v !== undefined) === true;
    const onPurpose = (k) => decided(k) || filedUnder.some((f) => planned.hidden.has(`${f}|${k}`)
      || [...(planned.moved.get(`${f}|${k}`) || [])].some((to) => {
        const [page, there = k] = to.split('|');
        return (here.has(page) && here.get(page).has(there)) || planned.hidden.has(`${page}|${there}`);
      }));
    const n = new Set(splitKeys(before[id]).filter((k) => !keys.has(k) && (siblings.some((o) => here.get(o).has(k)) || onPurpose(k)))).size;
    if (n) accounted.set(id, n);
  }
  return accounted;
}

/**
 * PURE.
 * @param {Array<{id?:string, title?:string}>} shows
 * @param {Array<{showId?:string}>} reviews
 * @param {{totalReviews?:number, perShowReviews?:Object<string,number>, perShowReviewKeys?:Object<string,string>}} baseline
 * @param {{hidden: Map<string,Set<string>>, moved: Map<string,Set<string>>}} [planned] reviews taken off on purpose
 * @returns {{shows: Array<{id:string, was:number, now:number}>, total: {was:number, now:number}|null}}
 */
function reviewLosses(shows, reviews, baseline, planned) {
  const now = reviews.length;
  const was = Number(baseline && baseline.totalReviews) || 0;
  const perShow = baseline && baseline.perShowReviews;
  // A baseline with no per-show counts cannot say which show lost them: any drop of the total counts.
  const known = !!perShow && Object.keys(perShow).length > 0;
  const total = now < was * (known ? 1 - MAX_TOTAL_LOSS : 1) ? { was, now } : null;
  if (!known) return { shows: [], total };
  const count = new Map();
  for (const r of reviews) if (r && r.showId) count.set(r.showId, (count.get(r.showId) || 0) + 1);
  const accounted = accountedReviews(shows, reviews, baseline, planned);
  const lost = [];
  for (const s of shows) {
    if (!s || !Object.hasOwn(perShow, s.id)) continue;
    const before = perShow[s.id];
    const after = count.get(s.id) || 0;
    const excused = accounted.get(s.id) || 0;
    const gone = before - after - excused;
    // The share is of the reviews not accounted for: moved ones must not water down a real loss.
    if ((gone >= MIN_LOST && gone >= (before - excused) * (1 - MAX_KEPT)) || (after === 0 && gone >= MIN_WIPED) || gone >= MIN_LOST_ANY) lost.push({ id: s.id, was: before, now: after });
  }
  return { shows: lost.sort((a, b) => (b.was - b.now) - (a.was - a.now)), total };
}

module.exports = { reviewLosses, accountedReviews, reviewKeysByShow };
