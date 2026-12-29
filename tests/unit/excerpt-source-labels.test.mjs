import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { excerptFieldsFor } = require('../../scripts/lib/aggregator-excerpt-labels');

const filled = d => Object.entries(excerptFieldsFor(d)).filter(([, v]) => v).map(([k]) => k);

test('each source fills only its own excerpt field', () => {
  for (const [source, field] of [
    ['westendtheatre', 'westEndTheatreExcerpt'], ['theatre-reviews', 'theatreReviewsExcerpt'],
    ['thestage-roundup', 'theStageExcerpt'], ['lbo-roundup', 'lboRoundupExcerpt'],
    ['bww-roundup-url-assign', 'bwwExcerpt'], ['dtli-domain-supplement', 'dtliExcerpt'],
    ['show-score-playwright', 'showScoreExcerpt'], ['playbill-verdict', 'playbillVerdictExcerpt'],
  ]) assert.deepEqual(filled({ source, excerpt: 'A fine night.' }), [field], source);
});

test('search and unknown sources fill nothing from the bare excerpt', () => {
  for (const source of ['serp-discovery', 'serp-discovery-per-critic', 'site-search', 'omc-discovery', undefined]) {
    assert.deepEqual(filled({ source, excerpt: 'snippet' }), [], String(source));
  }
});

test('fields set by name are kept, and the three legacy keys always exist', () => {
  const out = excerptFieldsFor({ source: 'westendtheatre', excerpt: 'wet', showScoreExcerpt: 'ss' });
  assert.equal(out.showScoreExcerpt, 'ss');
  assert.equal(out.westEndTheatreExcerpt, 'wet');
  assert.equal(out.dtliExcerpt, null);
  assert.equal(out.bwwExcerpt, null);
});

test('gather-reviews files excerpts through the helper', () => {
  const src = fs.readFileSync(new URL('../../scripts/gather-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /\.\.\.excerptFieldsFor\(reviewData, cleanText\)/);
  assert.doesNotMatch(src, /source !== 'serp-discovery' \? reviewData\.excerpt/);
});
