import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { cleanDiaryVenue } = require('./diary-venue.js');

test('BRO-9688: junk 1-2 char venues are dropped', () => {
  for (const v of ['L', 'Tv', 'P', ' x ', '', '   ']) assert.equal(cleanDiaryVenue(v), '');
  assert.equal(cleanDiaryVenue(undefined), '');
});
test('the O2 arena survives, and its zero-typo is repaired', () => {
  assert.equal(cleanDiaryVenue('O2'), 'O2');
  assert.equal(cleanDiaryVenue('02'), 'O2');
});
test('real venues pass through unchanged', () => {
  assert.equal(cleanDiaryVenue('Palace Theatre'), 'Palace Theatre');
  assert.equal(cleanDiaryVenue('The O2'), 'The O2');
});

test('real venues come back trimmed', () => {
  assert.equal(cleanDiaryVenue(' Palace Theatre '), 'Palace Theatre');
  assert.equal(cleanDiaryVenue(' 02 '), 'O2');
});
