// BRO-8994: on phones the critic's own rating follows the quote, not the lead-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../../src/components/ReviewsList.tsx', import.meta.url), 'utf8');
test('lead-in no longer carries the rating', () => {
  const lead = src.slice(src.indexOf('const leadIn'), src.indexOf('const quoteRating'));
  assert.ok(lead.length > 0);
  assert.ok(!lead.includes('{rating}'), 'rating must not be in the phone lead-in');
});
test('every clamped quote ends with the rating before the attribution', () => {
  const n = (src.match(/\{quoteRating\}\{attribution\}/g) || []).length;
  assert.equal(n, 3);
});
