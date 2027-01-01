'use strict';
// Which excerpt field a source's quote may fill (BRO-10129). gather-reviews used
// to file any non-search quote as both DTLI and Show Score text.
const { EXCERPT_FIELDS } = require('./excerpt-fields');

// Source prefix -> the one field its bare `excerpt` belongs in. A source not
// listed (search results, site search) has no curated quote, so it fills none.
const SOURCE_FIELD = [
  ['dtli', 'dtliExcerpt'],
  ['show-score', 'showScoreExcerpt'],
  ['bww', 'bwwExcerpt'],
  ['nyc-theatre', 'nycTheatreExcerpt'],
  ['lbo', 'lboRoundupExcerpt'],
  ['westendtheatre', 'westEndTheatreExcerpt'],
  ['theatre-reviews', 'theatreReviewsExcerpt'],
  ['thestage-roundup', 'theStageExcerpt'],
  ['stagedoor', 'stagedoorExcerpt'],
  ['playbill-verdict', 'playbillVerdictExcerpt'],
];

// Quotes a listing supplied. metaExcerpt is the review page's own headline and
// standfirst, so it is no independent evidence about that page.
const AGGREGATOR_EXCERPT_FIELDS = EXCERPT_FIELDS.filter((f) => f !== 'metaExcerpt');

function getAggregatorExcerpts(data) {
  return AGGREGATOR_EXCERPT_FIELDS.map((f) => data[f]).filter(Boolean);
}

/** Copy each aggregator quote `target` lacks from `other`. For merges that drop or delete `other`. */
function fillMissingExcerpts(target, other, clean = (t) => t) {
  for (const f of AGGREGATOR_EXCERPT_FIELDS) if (other[f] && !target[f]) target[f] = clean(other[f]);
  return target;
}

function excerptFieldForSource(source) {
  const s = String(source || '');
  const hit = SOURCE_FIELD.find(([prefix]) => s === prefix || s.startsWith(prefix + '-'));
  return hit ? hit[1] : null;
}

/** `row` with its bare `excerpt` also under its source's field. A field set by name is kept. */
function labelRowExcerpt(row) {
  const own = excerptFieldForSource(row.source);
  return own && row.excerpt && !row[own] ? { ...row, [own]: row.excerpt } : row;
}

/**
 * Excerpt fields for a new review file. A field the caller set by name is kept;
 * the bare `excerpt` goes to its own source's field only.
 * dtliExcerpt, bwwExcerpt and showScoreExcerpt are always present (null if empty).
 */
function excerptFieldsFor(reviewData, clean = (t) => t) {
  const own = excerptFieldForSource(reviewData.source);
  const out = { dtliExcerpt: null, bwwExcerpt: null, showScoreExcerpt: null };
  for (const field of EXCERPT_FIELDS) {
    const value = clean(reviewData[field] || (field === own ? reviewData.excerpt : null)) || null;
    if (value) out[field] = value;
  }
  return out;
}

/** The warning to print when a row's quote has no field to go in and is lost, else null. */
function droppedQuoteWarning({ showId, outletId, source, excerpt }) {
  if (!excerpt || excerptFieldForSource(source)) return null;
  return `Quote dropped: ${showId} ${outletId} source "${source || 'none'}" has no excerpt field (scripts/lib/aggregator-excerpt-labels.js)`;
}

module.exports = { AGGREGATOR_EXCERPT_FIELDS, getAggregatorExcerpts, fillMissingExcerpts, excerptFieldForSource, labelRowExcerpt, excerptFieldsFor, droppedQuoteWarning };
