import { readFileSync } from 'node:fs';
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

// Widening the readers must not let a page's own metadata act as a listing.
test('a page standfirst is not an aggregator excerpt', () => {
  const { getAggregatorExcerpts } = require('../../scripts/lib/excerpt-fields');
  assert.deepEqual(getAggregatorExcerpts({ metaExcerpt: 'standfirst', theStageExcerpt: 'quote' }), ['quote']);
  const { getBestText } = require('../../scripts/lib/cross-outlet-group');
  assert.equal(getBestText({ metaExcerpt: 'standfirst' }).source, 'none');
  assert.equal(getBestText({ westEndTheatreExcerpt: 'quote' }).source, 'excerpts');
});

test('readers see West End quotes: homepage heal and classifier sample', () => {
  const { isStaleGenericHomepageWrongShow } = require('../../scripts/lib/review-guards');
  const src = fs.readFileSync(new URL('../../scripts/lib/review-guards.js', import.meta.url), 'utf8');
  assert.match(src, /getAggregatorExcerpts\(data\)\n\s+\.find\(/);
  assert.equal(typeof isStaleGenericHomepageWrongShow, 'function');
  const prompts = fs.readFileSync(new URL('../../scripts/lib/classifier-prompts.js', import.meta.url), 'utf8');
  assert.match(prompts, /getLongestExcerpt\(reviewData\)/);
});

// The scorer's "additional curated excerpts" block must read every field a quote can now be filed under.
test('LLM input lists the West End quote fields', () => {
  const src = readFileSync(new URL('../../scripts/llm-scoring/input-builder.ts', import.meta.url), 'utf8');
  for (const f of ['westEndTheatreExcerpt', 'theatreReviewsExcerpt', 'theStageExcerpt']) assert.match(src, new RegExp(`addExcerpt\\(reviewFile\\.${f}\\b|reviewFile\\.${f}\\b`), f);
});
