// audience-mover-guard: refuse a Biggest Movers audience-grade move that comes
// from a broken snapshot, not from audiences (BRO-9282).
//
// Why: on 2026-12-07 Show Score served star-scale ratings (4.4 out of 5) and
// the scraper stored them as percents (fixed at the writer in BRO-8960). The
// weekly audience-history snapshot taken that day kept the bad values, so Now
// You See Me Live read as an F (16.8) a week ago and the 2026-12-07 newsletter
// draft showed "F to B+, up 7 grades" for a show whose grade never moved
// (82.8 on Nov 30, 82.9 now).
//
// Pure: no I/O (CLAUDE.md §15). Tests: audience-mover-guard.test.mjs.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { MIN_PLAUSIBLE_PERCENT } = require('../lib/show-score-rating-scale.js');
const { isSourceActive } = require('../lib/audience-weighting.js');

/** Sources stored on a 0-100 scale whose values at or below 5 can only be a mis-scaled star rating. */
const PERCENT_SOURCES = ['showScore', 'mezzanine', 'broadwayCom'];

/**
 * Only sources that count toward the grade (isSourceActive) are checked, so a
 * suppressed bad source cannot hide a real move.
 * @param {{sources?: Record<string, {score?: number, reviewCount?: number}|null>}} entry
 * @param {object} [show] shows.json row, for isSourceActive's market/recency gates
 * @returns {string|null} why the entry cannot be trusted, or null
 */
export function implausibleAudienceEntry(entry, show) {
  const sources = (entry && entry.sources) || {};
  for (const key of PERCENT_SOURCES) {
    const s = sources[key];
    if (!s || typeof s.score !== 'number') continue;
    if (!isSourceActive(key, s, show)) continue;
    if ((s.reviewCount || 0) > 0 && s.score < MIN_PLAUSIBLE_PERCENT) return `${key} score ${s.score} looks like a star rating, not a percent`;
  }
  return null;
}

/**
 * A grade move needs new audience reviews to explain it. A swing this large on
 * a few percent more reviews is a data change, not an audience change.
 * @returns {string|null}
 */
export function unexplainedAudienceSwing({ beforeScore, afterScore, beforeReviews, afterReviews }) {
  const swing = Math.abs(afterScore - beforeScore);
  const growth = beforeReviews > 0 ? (afterReviews - beforeReviews) / beforeReviews : 1;
  if (swing >= 20 && growth < 0.25) return `score moved ${swing.toFixed(1)} points on only ${Math.round(growth * 100)}% more reviews`;
  return null;
}
