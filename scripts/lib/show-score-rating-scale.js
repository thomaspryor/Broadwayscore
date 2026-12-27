'use strict';
/**
 * show-score-rating-scale — one place that turns a Show Score JSON-LD
 * aggregateRating into a 0-100 percentage.
 *
 * Why (BRO-8960, reader feedback #1224): Show Score serves the SAME page with
 * two different JSON-LD scales depending on the request:
 *   {"bestRating":100,"ratingValue":86,"reviewCount":21}   (percent)
 *   {"bestRating":5,  "ratingValue":4.3,"reviewCount":21}  (stars)
 * The audience scraper copied ratingValue verbatim and ignored bestRating, so on
 * 2026-12-07 24 shows were stored as 4.3, 4.1, ... and the site showed "4.3%"
 * for The Conversation (true score 86%).
 *
 * Star-scale values lose a little precision (0.1 star = 2 points), so a percent
 * page is better when we can get one; this helper only guarantees the stored
 * number is on the right scale.
 *
 * Pure: no I/O (CLAUDE.md §15). Tests: show-score-rating-scale.test.mjs.
 */

const { parseJsonLd } = require('./jsonld');

/**
 * A 5-star value never exceeds 5, so a stored number at or below 5 cannot be told apart from stars and
 * is refused; 6 and up passes (lowest real stored Show Score percent across 788 shows was 47, 2026-12-08).
 */
const MIN_PLAUSIBLE_PERCENT = 6;

/**
 * @param {{ratingValue?: unknown, bestRating?: unknown, worstRating?: unknown}} agg JSON-LD aggregateRating
 * @returns {{score: number|null, scale: number|null, reason: string|null}}
 *   score is an integer 0-100, or null when the scale cannot be determined.
 */
function normalizeAggregateRating(agg) {
  if (!agg || typeof agg !== 'object') return { score: null, scale: null, reason: 'no-aggregate-rating' };
  const value = Number(agg.ratingValue);
  if (agg.ratingValue === null || agg.ratingValue === undefined || agg.ratingValue === '' || !Number.isFinite(value) || value < 0) {
    return { score: null, scale: null, reason: 'bad-rating-value' };
  }
  const best = Number(agg.bestRating);
  const worst = agg.worstRating === undefined || agg.worstRating === null || agg.worstRating === '' ? 0 : Number(agg.worstRating);
  if (Number.isFinite(best) && Number.isFinite(worst) && best > worst) {
    const pct = Math.round(((value - worst) / (best - worst)) * 100);
    if (pct < 0 || pct > 100) return { score: null, scale: best, reason: 'out-of-range' };
    return { score: pct, scale: best, reason: null };
  }
  // No usable bestRating. Above 5 can only be a percent; 5 or below could be
  // stars or a (never seen) near-zero percent, so refuse to guess.
  if (value > 5 && value <= 100) return { score: Math.round(value), scale: 100, reason: null };
  return { score: null, scale: null, reason: 'ambiguous-scale' };
}

/**
 * First usable aggregateRating in a page's JSON-LD blocks, normalized to 0-100.
 * @returns {{score: number|null, reviewCount: number|null, scale: number|null, reason: string|null}}
 */
function ratingFromJsonLd(html) {
  const out = { score: null, reviewCount: null, scale: null, reason: null };
  const blocks = String(html || '').match(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const block of blocks) {
    // parseJsonLd flattens bare nodes, arrays and @graph wrappers (scripts/lib/jsonld.js).
    for (const node of parseJsonLd(block.replace(/<script[^>]*>/i, '').replace(/<\/script>/i, ''))) {
      if (!node || !node.aggregateRating) continue;
      const n = normalizeAggregateRating(node.aggregateRating);
      if (n.score == null) {
        // Remember why the first one failed, but let a later, usable rating win.
        if (!out.reason) out.reason = n.reason;
        continue;
      }
      return { score: n.score, reviewCount: node.aggregateRating.reviewCount ?? null, scale: n.scale, reason: null };
    }
  }
  return out;
}

/** True when a stored Show Score percent is on the 0-100 scale (not a 5-star value). */
function isPlausibleShowScorePercent(score) {
  return typeof score === 'number' && Number.isFinite(score) && score >= MIN_PLAUSIBLE_PERCENT && score <= 100;
}

/**
 * Audience sources stored on a 0-100 scale. A score below MIN_PLAUSIBLE_PERCENT
 * with reviews behind it can only be a star rating stored as a percent (the
 * 2026-12-07 Show Score leak: 4.4 stored for an 83% show).
 */
const PERCENT_SCALE_AUDIENCE_SOURCES = Object.freeze(['showScore', 'mezzanine', 'broadwayCom']);

/**
 * True when an audience-buzz source entry looks like a star rating stored as a
 * percent. Shared by the weekly audience-history snapshot (BRO-9285) and the
 * newsletter movers guard (BRO-9282) so both read "mis-scaled" the same way.
 * @param {string} key source key in audience-buzz (showScore, mezzanine, ...)
 * @param {{score?: number, reviewCount?: number}|null|undefined} src
 */
function isStarScaleLeak(key, src) {
  if (!PERCENT_SCALE_AUDIENCE_SOURCES.includes(key)) return false;
  if (!src || typeof src.score !== 'number' || !Number.isFinite(src.score)) return false;
  return (src.reviewCount || 0) > 0 && src.score < MIN_PLAUSIBLE_PERCENT;
}

module.exports = { MIN_PLAUSIBLE_PERCENT, PERCENT_SCALE_AUDIENCE_SOURCES, normalizeAggregateRating, ratingFromJsonLd, isPlausibleShowScorePercent, isStarScaleLeak };
