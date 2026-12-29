// BRO-10255: a page that prints its byline twice must not store the name twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { sanitizeCriticName } = createRequire(import.meta.url)('../../scripts/lib/byline-normalization.js');

test('a name printed twice in a row is stored once', () => {
  assert.equal(sanitizeCriticName('Steven Kirkpatrick & Charles Boyington Steven Kirkpatrick & Charles Boyington'), 'Steven Kirkpatrick & Charles Boyington');
  assert.equal(sanitizeCriticName('Emma Foxhall emma foxhall'), 'Emma Foxhall');
  assert.equal(sanitizeCriticName('Helen Shaw, Helen Shaw'), 'Helen Shaw');
});

test('names that only look alike are kept', () => {
  for (const n of ['Duran Duran', 'Helen Shaw', 'Mary Jane Mary Ann', 'Lin Lin Lin Lin Wu', 'Anna Smith and Anna Jones']) assert.equal(sanitizeCriticName(n), n);
});
