'use strict';
// Which excerpt field a source's quote may fill (BRO-10129). gather-reviews used
// to file any non-search quote as both DTLI and Show Score text.
const { EXCERPT_FIELDS } = require('./excerpt-fields');

// Source prefix -> the one field its `excerpt` belongs in. A source not listed
// (search results, site search) has no curated quote, so it fills none.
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

function excerptFieldForSource(source) {
  const s = String(source || '');
  const hit = SOURCE_FIELD.find(([prefix]) => s === prefix || s.startsWith(prefix + '-'));
  return hit ? hit[1] : null;
}

/**
 * Excerpt fields for a new review file. A field the caller set by name is kept;
 * the bare `excerpt` goes to its own source's field only.
 * dtliExcerpt, bwwExcerpt and showScoreExcerpt are always present (null if empty).
 */
function excerptFieldsFor(reviewData, clean = (t) => t) {
  const own = excerptFieldForSource(reviewData.source);
  const out = {};
  for (const field of EXCERPT_FIELDS) {
    const value = clean(reviewData[field] || (field === own ? reviewData.excerpt : null)) || null;
    if (value) out[field] = value;
  }
  return { dtliExcerpt: null, bwwExcerpt: null, showScoreExcerpt: null, ...out };
}

module.exports = { excerptFieldsFor, excerptFieldForSource };
