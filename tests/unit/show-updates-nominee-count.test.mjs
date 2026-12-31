// The weekly show updates email must print the nomination total the show page prints (BRO-10384).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { awardCounts, diffShowUpdates } = createRequire(import.meta.url)('../../scripts/lib/show-updates.js');

const now = new Date('2027-05-01T14:00:00Z');
const lines = (prev, cur) => diffShowUpdates({ awards: prev }, { awards: cur }, { now }).changes.map((c) => c.message);
const entry = (categories, nominationCount) => ({
  dramadesk: { season: '2026-27', wins: [], nominatedFor: categories, ...(nominationCount && { nominationCount }) },
});

test('two nominees in one category are two nominations', () => {
  assert.deepEqual(lines({}, awardCounts(entry(['Musical', 'Lead Performance'], 3))), ['Nominated for 3 Drama Desk Awards']);
});

test('a body with no nominee total keeps the category count', () => {
  assert.deepEqual(lines({}, awardCounts(entry(['Musical', 'Lead Performance']))), ['Nominated for 2 Drama Desk Awards']);
});

test('switching to the nominee count is not news for a show already recorded the old way', () => {
  const oldSnapshot = { dramadesk: { n: 2, w: 0, y: 2027 } };
  assert.deepEqual(lines(oldSnapshot, awardCounts(entry(['Musical', 'Lead Performance'], 3))), []);
  assert.deepEqual(lines(oldSnapshot, awardCounts(entry(['Musical', 'Lead Performance', 'Book'], 4))), ['Nominated for 4 Drama Desk Awards']);
});

test('a second nominee added to a category later is news', () => {
  assert.deepEqual(lines(awardCounts(entry(['Lead Performance'], 1)), awardCounts(entry(['Lead Performance'], 2))), ['Nominated for 2 Drama Desk Awards']);
});

test('a category filled in later without changing the total is not news', () => {
  assert.deepEqual(lines(awardCounts(entry(['Lead Performance'], 2)), awardCounts(entry(['Lead Performance', 'Musical'], 2))), []);
});
