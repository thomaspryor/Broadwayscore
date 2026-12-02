/**
 * BRO-8648: same-url canonical choice must not crown a far-dated stub.
 *
 * Two corpus shapes, both picked wrong by score richness before rule 2c''
 * (fix-circular-duplicate-pairs.chooseCanonical):
 *   - Great Comet 2016: "guardian--jesse-green" stub dated 2016 carrying the
 *     2024 Donmar Guardian url, real "guardian--arifa-akbar" dated 2024-12-17.
 *   - Back to the Future WE: "guardian--paul-raven" dated 2026-01-23 on Arifa
 *     Akbar's 2021/sep/13 Guardian review.
 *
 * Run: node --test tests/unit/same-url-date-attestation-bro8648.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chooseCanonical } = require('../../scripts/fix-circular-duplicate-pairs.js');

const TEXT = 'How does a car speed at 88mph on stage? That must have been the biggest challenge for this musical adaptation.';
const BTTF = 'https://www.theguardian.com/stage/2021/sep/13/back-to-the-future-the-musical-review-adelphi-theatre';

function rec(criticName, publishDate, extra = {}) {
  return { outletId: 'guardian', criticName, url: BTTF, publishDate, fullText: TEXT, contentTier: 'complete', ...extra };
}

test('far-dated stub with the richer score loses to the record dated in the url year (both orders)', () => {
  // The stub carries more score signals: before 2c'' rule 3 (score richness) crowned it.
  const stub = rec('Paul Raven', '2026-01-23', { assignedScore: 60, originalScore: '3/5 stars', llmScore: { score: 60 } });
  const real = rec('Arifa Akbar', '2021-09-13', { originalScore: '3/5 stars' });
  assert.equal(chooseCanonical('guardian--paul-raven.json', stub, 'guardian--arifa-akbar.json', real).canonical, 'guardian--arifa-akbar.json');
  assert.equal(chooseCanonical('guardian--arifa-akbar.json', real, 'guardian--paul-raven.json', stub).canonical, 'guardian--arifa-akbar.json');
  assert.match(chooseCanonical('guardian--paul-raven.json', stub, 'guardian--arifa-akbar.json', real).reason, /^date:/);
});

test('older stub grafted onto a newer url loses too (Great Comet shape, long-form publishDate)', () => {
  const url = 'https://www.theguardian.com/stage/2024/dec/17/natasha-pierre-and-the-great-comet-of-1812-review-donmar-warehouse-london';
  const stub = rec('Jesse Green', 'November 15, 2016', { url, assignedScore: 74, llmScore: { score: 74 } });
  const real = rec('Arifa Akbar', '2024-12-17', { url, originalScore: '4/5 stars' });
  assert.equal(chooseCanonical('guardian--jesse-green.json', stub, 'guardian--arifa-akbar.json', real).canonical, 'guardian--arifa-akbar.json');
});

test('rule stays out of the way: 1-year drift, undated url, missing publishDate', () => {
  const near = rec('Paul Raven', '2022-01-05', { assignedScore: 60, llmScore: { score: 60 } });
  const real = rec('Arifa Akbar', '2021-09-13');
  assert.doesNotMatch(chooseCanonical('guardian--paul-raven.json', near, 'guardian--arifa-akbar.json', real).reason, /^date:/);

  const undatedUrl = 'https://www.example.com/reviews/back-to-the-future-2021-review';
  const a = rec('Paul Raven', '2026-01-23', { url: undatedUrl });
  const b = rec('Arifa Akbar', '2021-09-13', { url: undatedUrl });
  assert.doesNotMatch(chooseCanonical('a--paul-raven.json', a, 'a--arifa-akbar.json', b).reason, /^date:/);

  const noDate = rec('Paul Raven', undefined);
  assert.doesNotMatch(chooseCanonical('guardian--paul-raven.json', noDate, 'guardian--arifa-akbar.json', real).reason, /^date:/);
});
