// BRO-10372: a round-up quote on a raw row reaches a review file that already exists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const normalization = require('../../scripts/lib/review-normalization.js');
const mergeReviews = (a, b, script = 'gather-reviews') => normalization.mergeReviews(a, b, {}, { script });

const URL = 'https://www.thetimes.com/culture/theatre/article/hamlet-review-abc123';
const file = (over = {}) => ({
  showId: 'hamlet-west-end-2026', outletId: 'times-uk', outlet: 'The Times',
  criticName: 'Clive Davis', url: URL, source: 'serp', ...over,
});
const row = (source, over = {}) => ({ ...file(), source, excerpt: 'A thrilling night.', ...over });

for (const [source, field] of [
  ['westendtheatre', 'westEndTheatreExcerpt'],
  ['theatre-reviews', 'theatreReviewsExcerpt'],
  ['thestage-roundup', 'theStageExcerpt'],
  ['stagedoor', 'stagedoorExcerpt'],
  ['lbo', 'lboRoundupExcerpt'],
  ['playbill-verdict', 'playbillVerdictExcerpt'],
]) {
  test(`${source} quote fills ${field} on an existing file`, () => {
    const merged = mergeReviews(file(), row(source));
    assert.equal(merged[field], 'A thrilling night.');
    assert.equal(merged.dtliExcerpt, undefined);
    assert.equal(merged.showScoreExcerpt, undefined);
  });
}

test('an existing quote is not overwritten', () => {
  const merged = mergeReviews(file({ stagedoorExcerpt: 'Old.' }), row('stagedoor'));
  assert.equal(merged.stagedoorExcerpt, 'Old.');
});

test('a source with no curated quote fills nothing', () => {
  const merged = mergeReviews(file(), row('gather-reviews'));
  assert.deepEqual(Object.keys(merged).filter((k) => k.endsWith('Excerpt')), []);
});

test('a pinned url does not refuse the quote', () => {
  const merged = mergeReviews(file({ urlVerified: true }), row('stagedoor', { url: 'https://www.thetimes.com/article/hamlet-review-def456' }));
  assert.equal(merged.url, URL);
  assert.equal(merged.stagedoorExcerpt, 'A thrilling night.');
});

test('a row pointing back at a url the file was moved away from fills nothing', () => {
  const old = 'https://www.thetimes.com/culture/theatre/article/other-production-review';
  const merged = mergeReviews(file({ previousUrl: old, urlVerified: true }), row('stagedoor', { url: old }));
  assert.equal(merged.stagedoorExcerpt, undefined);
});

for (const [name, fileOver, rowOver] of [
  ['another outlet', {}, { outletId: 'guardian', outlet: 'The Guardian' }],
  ['another named critic', {}, { criticName: 'Arifa Akbar' }],
  ['a wrongProduction file', { wrongProduction: true }, {}],
  ['a wrongShow file', { wrongShow: true }, {}],
]) {
  test(`${name} gets no quote`, () => {
    const merged = mergeReviews(file(fileOver), row('stagedoor', rowOver));
    assert.equal(merged.stagedoorExcerpt, undefined);
  });
}

test('a first-name byline still fills', () => {
  assert.equal(mergeReviews(file(), row('stagedoor', { criticName: 'Clive' })).stagedoorExcerpt, 'A thrilling night.');
});

test('a cleanup merge of two files does not relabel the bare excerpt', () => {
  assert.equal(mergeReviews(file(), row('stagedoor'), 'cleanup-review-sources').stagedoorExcerpt, undefined);
});
