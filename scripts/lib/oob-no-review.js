'use strict';
/**
 * Off-Off-Broadway shows that expect no critic reviews (BRO-9256, BRO-9209 option D).
 * An OOB show (Off-Broadway in a venue under 100 seats) with no critic reviews on file sits behind
 * the "Off-Off-Bway" pill or only has a page and search entry. Social posts and opening-night
 * polling skip it: nothing to post, and the SERP/aggregator passes would spend credits on
 * pages that 404. One owner override: homepageInclude still posts.
 * Pure functions; callers pass the review count from the public show file or reviews.json.
 */
const fs = require('fs');
const path = require('path');
const { offOffBroadwayFor } = require('./off-off-broadway');

let cache = null;
/** data/venue-info.json `venues` and data/venue-rooms.json `rooms`; empty objects when absent. */
function loadVenueContext(dataDir = path.join(__dirname, '..', '..', 'data')) {
  if (cache && cache.dir === dataDir) return cache;
  const read = (f, key) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8'))[key] || {}; } catch { return {}; } };
  cache = { dir: dataDir, venues: read('venue-info.json', 'venues'), rooms: read('venue-rooms.json', 'rooms') };
  return cache;
}

/**
 * True when the show is Off-Off-Broadway and has no critic reviews.
 * @param {object} show shows.json row
 * @param {number} reviewCount critic reviews on file (public file `rc`)
 * @param {{venues?: object, rooms?: object}} [ctx] defaults to the data files
 */
function oobExpectsNoReviews(show, reviewCount, ctx) {
  const { venues, rooms } = ctx || loadVenueContext();
  if (!offOffBroadwayFor(show, venues, rooms)) return false;
  return !(Number.isFinite(reviewCount) && reviewCount > 0);
}

/** Day-0 and day-1 sweeps always run (reviews may still land); later sweeps stop for an OOB show with none. */
const OOB_POLL_GRACE_DAYS = 2;

/**
 * True when opening-night polling should drop this show: Off-Off-Broadway, no critic reviews on
 * file, and the grace days have passed. A show that picked up a review keeps polling.
 */
function skipOobPolling(show, reviewCount, daysSinceOpening, ctx) {
  return daysSinceOpening >= OOB_POLL_GRACE_DAYS && oobExpectsNoReviews(show, reviewCount, ctx);
}

/** { showId: count } of critic reviews from reviews.json `reviews`. */
function reviewCountsByShow(reviews) {
  const counts = {};
  for (const r of reviews || []) if (r && r.showId) counts[r.showId] = (counts[r.showId] || 0) + 1;
  return counts;
}

/**
 * Opening-night poller selection. Fails OPEN: any error loading reviews.json or
 * evaluating a show keeps the show polling (the pre-BRO-9256 behaviour), so an
 * OOB optimisation can never stop Broadway polling.
 * Returns { kept, skipped } (arrays of show objects).
 */
function selectPollableShows(opened, now, opts = {}) {
  let counts = null;
  try {
    const reviews = opts.reviews !== undefined ? opts.reviews : JSON.parse(fs.readFileSync(opts.reviewsPath || path.join(__dirname, '../../data/reviews.json'), 'utf8')).reviews;
    if (!Array.isArray(reviews)) throw new Error('reviews.json has no reviews array');
    counts = reviewCountsByShow(reviews);
  } catch (e) {
    return { kept: opened.slice(), skipped: [], error: e.message };
  }
  const kept = [], skipped = [];
  for (const s of opened) {
    let skip = false;
    try {
      const days = Math.floor((now - new Date(s.openingDate)) / 86400000);
      skip = skipOobPolling(s, counts[s.id] || 0, days, opts.ctx);
    } catch (e) { skip = false; }
    (skip ? skipped : kept).push(s);
  }
  return { kept, skipped };
}

module.exports = { selectPollableShows, oobExpectsNoReviews, skipOobPolling, reviewCountsByShow, loadVenueContext, OOB_POLL_GRACE_DAYS };
