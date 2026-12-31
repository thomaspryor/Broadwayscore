import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { extractScore } = createRequire(import.meta.url)('../../scripts/lib/score-extractors.js');

const body = 'A sharp evening with a strong company and a set that does a great deal with very little. '.repeat(12);
const read = (stars) => (extractScore('', `${body}${stars}`, 'londonpubtheatres') || {}).originalScore;

test('a half star printed after whole ones is part of the rating (London Pub Theatres, 13 reviews stood half a star low)', () => {
  assert.equal(read('★★★ ½ By A Critic'), '3.5/5 stars');
  assert.equal(read('★★★★½'), '4.5/5 stars');
  assert.equal(read('★★★ 1/2'), '3.5/5 stars');
});

test('whole ratings, drawn empty stars, and a "1/2" that is a price or a date stay as they were', () => {
  assert.equal(read('★★★★ By A Critic'), '4/5 stars');
  assert.equal(read('★★★☆☆'), '3/5 stars');
  assert.equal(read('★★★★ 1/2 price tickets'), '4/5 stars');
  assert.equal(read('★★★★ 1/2/2026'), '4/5 stars');
  assert.equal(read('★★★★★ ½'), '5/5 stars');
});
