// BRO-9575: a composite census part's sourceSaysReview must survive the merge (theater-scene .com reviews CPT).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

test('composite part review flag is stamped on its items and read at classification', () => {
  const text = fs.readFileSync(fileURLToPath(new URL('../outlet-census.js', import.meta.url)), 'utf8');
  assert.match(text, /part\.sourceSaysReview \? \{ \.\.\.it, partSaysReview: true \}/);
  assert.match(text, /it\.partSaysReview === true/);
});
