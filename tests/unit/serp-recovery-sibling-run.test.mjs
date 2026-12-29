import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { siblingRunForCandidate } = require('../../scripts/lib/serp-sibling-run');
const shows = [
  { id: 'old', title: 'A Number', openingDate: '2020-02-19' },
  { id: 'new', title: 'A Number', openingDate: '2022-02-01' },
  { id: 'other', title: 'Another', openingDate: '2020-02-19' },
];
test('rejects a candidate dated by a sibling opening', () => {
  assert.equal(siblingRunForCandidate(shows[1], shows, '2020-02-19'), 'old');
  assert.equal(siblingRunForCandidate(shows[1], shows, 'February 19th, 2020'), 'old');
});
test('keeps the target run and unrelated or missing dates', () => {
  for (const date of ['2022-02-02', '2010-01-01', null, 'nonsense']) {
    assert.equal(siblingRunForCandidate(shows[1], shows, date), null);
  }
});
test('does not reject tours or a declared prior run', () => {
  assert.equal(siblingRunForCandidate({ ...shows[1], category: 'tour' }, shows, '2020-02-19'), null);
  assert.equal(siblingRunForCandidate({ ...shows[1], priorRuns: [{ openingDate: '2020-02-19', closingDate: '2020-03-14' }] }, shows, '2020-02-19'), null);
});
