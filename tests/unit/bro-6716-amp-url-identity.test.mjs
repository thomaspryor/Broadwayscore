// BRO-6716: the gap audit's URL identity must treat a trailing /amp segment as
// the same article, in both directions (cited AMP vs live canonical, and cited
// canonical vs a review stored at its AMP URL).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { gapUrlIdentity } = require('../../scripts/audit-show-review-gap.js');

test('gapUrlIdentity: cited /amp/ matches the live canonical URL (Oh, Mary! LouReviews)', () => {
  const live = 'https://loureviews.blog/2025/12/19/theatre-review-oh-mary-trafalgar-theatre/';
  assert.equal(gapUrlIdentity(live + 'amp/'), gapUrlIdentity(live));
  assert.equal(gapUrlIdentity(live + 'amp'), gapUrlIdentity(live));
});

test('gapUrlIdentity: a review stored at /amp matches the bare citation (Express)', () => {
  const stored = 'https://www.express.co.uk/entertainment/theatre/343446/Theatre-review-Jumpy-Duke-of-York-s-Theatre-London/amp';
  assert.equal(gapUrlIdentity(stored), gapUrlIdentity('https://express.co.uk/entertainment/theatre/343446/Theatre-review-Jumpy-Duke-of-York-s-Theatre-London'));
});

test('gapUrlIdentity: amp inside a slug or mid-path is untouched', () => {
  assert.notEqual(gapUrlIdentity('https://x.com/amp-review/'), gapUrlIdentity('https://x.com/'));
  assert.notEqual(gapUrlIdentity('https://x.com/2026/champ/'), gapUrlIdentity('https://x.com/2026/ch/'));
  assert.notEqual(gapUrlIdentity('https://x.com/amp/2026/review/'), gapUrlIdentity('https://x.com/2026/review/'));
  // Article-id query kept: the suffix still strips.
  assert.equal(gapUrlIdentity('https://x.com/review/amp/?p=12'), gapUrlIdentity('https://x.com/review/?p=12'));
});
