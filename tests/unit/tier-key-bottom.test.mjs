// Owner 2026-12-08: the tier-weights key sits under the last review, and the
// phone date follows the quote instead of sitting under the score box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../../src/components/ReviewsList.tsx', import.meta.url), 'utf8');
test('tier key renders after the review cards and the show-more button', () => {
  const key = src.indexOf('data-testid="tier-scale"');
  assert.ok(key > 0, 'tier key present');
  assert.ok(key > src.indexOf('{displayedReviews.map((review, i) => ('), 'key comes after the review cards');
  assert.ok(key > src.indexOf('{shouldCollapse && ('), 'key comes after the show-more button');
});
test('phone date is part of the after-quote text, not the score column', () => {
  const after = src.slice(src.indexOf('const quoteRating'), src.indexOf('const attribution'));
  assert.match(after, /data-testid="review-date-mobile"/);
  const meter = src.indexOf('aria-valuemax={100}');
  assert.ok(!src.slice(meter, meter + 600).includes('review-date-mobile'), 'no date under the score box');
});
