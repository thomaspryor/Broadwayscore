'use strict';
/**
 * BRO-8455 item 1: a URL-less review file whose only source is an NYC Theatre / NYSR roundup excerpt is
 * about a New York production. On a city-hub regional row or a tour row it is the Broadway/Off-Broadway run
 * of the same title (purpose-regional-2026 carried the 2025 Broadway run's TheaterMania, NY Post and Broadway
 * News excerpts; the-cottage-regional-2026 the 2023 run's). scrape-nyc-theatre-roundups.js already skips
 * regional shows (BRO-7453); this is the rebuild-side guard for files that landed before it or by another route.
 * BRO-7702: London rows too, for the NYC Theatre source only (New York Stage Review does cover London openings):
 * heathers-the-musical-west-end-2024 and our-town-off-west-end-2026 scored the New York runs' excerpts.
 * Pure; no I/O.
 */
const { LONDON_CATEGORIES } = require('./tour-family');
const ALL_EXCERPTS = require('./excerpt-fields').EXCERPT_FIELDS;
const ROUNDUP_SOURCES = new Set(['nyc-theatre', 'nyc-theatre-roundups', 'nysr']);
const OWN_BODY_FIELDS = ['fullText', 'bwwExcerpt', 'dtliExcerpt', 'showScoreExcerpt', 'playbillExcerpt'];
const EXCERPT_FIELDS = ['nycTheatreExcerpt', 'nysrExcerpt'];
// The part of the two lists above that never covers London.
const NYC_ONLY_SOURCES = new Set(['nyc-theatre', 'nyc-theatre-roundups']);
const NYC_ONLY_EXCERPT_FIELDS = ['nycTheatreExcerpt'];
// Any other aggregator's excerpt means the file is not roundup-only.
const LONDON_SCORE_FIELDS = ['aggregatorStars', 'originalScore', 'westEndTheatreScore'];
const LONDON_BODY_FIELDS = ALL_EXCERPTS.filter((k) => k !== 'nycTheatreExcerpt');

/** Shows whose reviews are never from a New York production: city-hub regional rows and tours. */
function isLocalOrTourShow(show) {
  if (!show) return false;
  return show.localOnly === true || show.category === 'regional' || show.category === 'tour' || show.market === 'tour' || show.market === 'regional';
}

/**
 * @param {{ url?: string|null, source?: string, sources?: string[] }} review
 * @param {{ localOnly?: boolean, category?: string, market?: string }} show
 * @returns {boolean} true when the review must not count for this show
 */
function isNycRoundupExcerptOnLocalShow(review, show) {
  const london = !!show && LONDON_CATEGORIES.has(show.category);
  if (!review || !(london || isLocalOrTourShow(show))) return false;
  if (review.url) return false; // a real outlet URL is judged by the other guards (venue mismatch, dates)
  const sources = london ? NYC_ONLY_SOURCES : ROUNDUP_SOURCES;
  const fromRoundup = sources.has(review.source) || (Array.isArray(review.sources) && review.sources.some((s) => sources.has(s)));
  const hasExcerpt = (london ? NYC_ONLY_EXCERPT_FIELDS : EXCERPT_FIELDS).some((k) => review[k]);
  // Another substantive body (own full text or a local aggregator excerpt) means the file is not roundup-only.
  if (OWN_BODY_FIELDS.some((k) => review[k])) return false;
  // A London file is roundup-only when nothing else vouches for it: no other excerpt, relayed star rating or source
  // (WestEndTheatre files a url-less review with stars and no excerpt).
  if (london && (LONDON_BODY_FIELDS.some((k) => review[k]) || LONDON_SCORE_FIELDS.some((k) => review[k] != null)
    || [review.source, ...(Array.isArray(review.sources) ? review.sources : [])].some((s) => s && !NYC_ONLY_SOURCES.has(s)))) return false;
  return fromRoundup || hasExcerpt;
}

module.exports = { isNycRoundupExcerptOnLocalShow, isLocalOrTourShow, ROUNDUP_SOURCES };
