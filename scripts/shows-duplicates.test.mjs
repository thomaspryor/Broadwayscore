// BRO-9476: the same upcoming run listed twice under two houses (evita + evita-2027) slipped past the same-house duplicate rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findUpcomingSameTitlePairs } = require('./lib/upcoming-same-title-dupes.js');

const row = (id, o = {}) => ({ id, title: 'Evita', category: 'broadway', status: 'upcoming', previewsStartDate: '2027-02-27', openingDate: '2027-03-25', ...o });

test('flags one upcoming run listed under two houses (the Evita 2027 pair)', () => {
  const shows = [row('evita-2026', { venue: 'Winter Garden Theatre' }), row('evita-2027', { title: 'EVITA', venue: 'Gerald Schoenfeld Theatre', previewsStartDate: '2027-03-21', openingDate: null })];
  assert.deepEqual(findUpcomingSameTitlePairs(shows), [['evita-2026', 'evita-2027']]);
});

test('does not flag a single row, a closed earlier run, a regional pair, or a different category', () => {
  assert.deepEqual(findUpcomingSameTitlePairs([row('a')]), []);
  assert.deepEqual(findUpcomingSameTitlePairs([row('evita-2012', { status: 'closed', openingDate: '2012-04-05', previewsStartDate: '2012-03-12', closingDate: '2012-06-30' }), row('evita-2026')]), []);
  assert.deepEqual(findUpcomingSameTitlePairs([row('r1', { category: 'regional' }), row('r2', { category: 'regional' })]), []);
  assert.deepEqual(findUpcomingSameTitlePairs([row('b1'), row('w1', { category: 'west-end' })]), []);
});

test('honours priorRunOf only for the pair it names, and ignores non-overlapping dated runs', () => {
  assert.deepEqual(findUpcomingSameTitlePairs([row('a'), row('b', { priorRunOf: 'a' })]), []);
  assert.deepEqual(findUpcomingSameTitlePairs([row('a'), row('b', { priorRunOf: 'old' })]), [['a', 'b']]);
  assert.deepEqual(findUpcomingSameTitlePairs([row('a', { closingDate: '2027-06-01' }), row('b', { previewsStartDate: '2027-09-01', openingDate: '2027-09-15' })]), []);
});

test('catches previews twins and uncategorized Broadway rows, but not an open run plus an announcement', () => {
  assert.deepEqual(findUpcomingSameTitlePairs([row('a', { status: 'previews' }), row('b', { status: 'previews' })]), [['a', 'b']]);
  assert.deepEqual(findUpcomingSameTitlePairs([row('a', { category: null }), row('b')]), [['a', 'b']]);
  assert.deepEqual(findUpcomingSameTitlePairs([row('a', { status: 'open' }), row('b')]), []);
});
