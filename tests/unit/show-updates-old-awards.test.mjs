// Corrections to past ceremonies must never reach followers as news (BRO-10296).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { awardCounts, diffShowUpdates } = createRequire(import.meta.url)('../../scripts/lib/show-updates.js');

const lines = (before, after, now) =>
  diffShowUpdates({ awards: awardCounts(before) }, { awards: awardCounts(after) }, { now: new Date(now) })
    .changes.map((c) => c.message);
const olivier = (season, noms, wins) => ({ olivier: { season, nominations: noms, wins: Array(wins).fill('x') } });

test('an old ceremony added or corrected later is not news', () => {
  assert.deepEqual(lines({}, olivier('2017-18', 10, 7), '2026-12-31T14:00:00Z'), []);
  assert.deepEqual(lines(olivier('2010-11', 5, 2), olivier('2010-11', 6, 4), '2026-12-31T14:00:00Z'), []);
  assert.deepEqual(lines({}, { pulitzer: { year: 2016, wins: ['Drama'] } }, '2026-12-31T14:00:00Z'), []);
});

test('last spring is not news in December, but a fresh ceremony is', () => {
  assert.deepEqual(lines({}, olivier('2025-26', 2, 1), '2026-12-31T14:00:00Z'), []);
  assert.deepEqual(lines(olivier('2025-26', 2, 0), olivier('2025-26', 2, 1), '2026-04-16T14:00:00Z'), ['Won 1 Olivier Award']);
  assert.deepEqual(lines({}, olivier('2026-27', 3, 0), '2027-03-11T14:00:00Z'), ['Nominated for 3 Olivier Awards']);
  assert.deepEqual(lines({}, { pulitzer: { year: 2027, wins: ['Drama'] } }, '2027-05-06T14:00:00Z'), ['Won 1 Pulitzer Prize']);
});

test('an award with no season on record is not sent', () => {
  assert.deepEqual(lines({}, { obie: { wins: ['Special Citation'] } }, '2026-12-31T14:00:00Z'), []);
});
