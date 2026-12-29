// RULE21: a rejected duplicate must not be mistaken for the published excerpt.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
const require = createRequire(import.meta.url);
const { shippedByAnotherFile } = require('../../scripts/lib/sweep-shipped-source.js');

test('identifies a published excerpt by its direct duplicate, score, byline and quote', () => {
  const quote = 'A deliberately synthetic excerpt with enough words to identify the published review.';
  const url = 'https://example.com/review';
  const sibling = { filename: 'clean.json', data: { url, criticName: 'A Critic', outletId: 'outlet', contentTier: 'excerpt', assignedScore: 71, dtliExcerpt: `Verdict: ${quote}` } };
  const bad = { filename: 'bad.json', data: { url, criticName: 'A Critic', outletId: 'outlet', duplicateOf: 'clean.json', contentTier: 'invalid', assignedScore: 66, wrongShow: true, dtliExcerpt: quote } };
  const row = { url, criticName: 'A Critic', outletId: 'outlet', contentTier: 'excerpt', assignedScore: 71, pullQuote: quote };
  const check = (file = bad, owner = sibling, published = row) => shippedByAnotherFile(file, [file, owner], {}, [published]);
  assert.equal(check(), true);
  for (const change of [{ assignedScore: 66 }, { contentTier: 'complete' }, { pullQuote: 'short' }, { criticName: 'Other Critic' }]) assert.equal(check(bad, sibling, { ...row, ...change }), false);
  assert.equal(check({ ...bad, data: { ...bad.data, fullText: 'potentially contaminated body' } }), false);
  assert.equal(check({ ...bad, data: { ...bad.data, duplicateOf: 'other.json' } }), false);
  assert.equal(check(bad, { ...sibling, data: { ...sibling.data, wrongShow: true } }), false);
  assert.equal(check(bad, { ...sibling, data: { ...sibling.data, contentVerification: { wrongArticle: true } } }), false);
});
