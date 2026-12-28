import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { minReviews } from './min-reviews-for-show.mjs';

test('a short West End run prints its score at 3 reviews, like the site', () => {
  assert.equal(minReviews({ id: 'x-west-end-2026', category: 'west-end', openingDate: '2026-12-16', closingDate: '2027-02-06' }), 3);
  assert.equal(minReviews({ id: 'x-2026', category: 'broadway', type: 'special' }), 3);
});

test('a long run keeps its market minimum', () => {
  assert.equal(minReviews({ id: 'x-west-end-2026', category: 'west-end', openingDate: '2026-01-16', closingDate: '2027-02-06' }), 5);
  assert.equal(minReviews({ id: 'x-2026', category: 'broadway', openingDate: '2026-12-16' }), 5);
  assert.equal(minReviews('off-broadway'), 3);
  assert.equal(minReviews({ id: 'x-off-west-end-2026', category: 'off-west-end' }), 3);
});

test('the generator passes the show, never its bare category', () => {
  const src = readFileSync(new URL('./generate.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /minReviews\([\w.]+\.category\)/);
});
