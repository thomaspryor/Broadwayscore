// BRO-10275: an all-time row is one run's figures; columns from two rows never mix.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pickAllTimeRow } = require('../../scripts/lib/alltime-row');
const { applyAllTimeAttribution } = require('../../scripts/lib/alltime-attribution');

const longacre2022 = { gross: 14258010, performances: 98, attendance: 96155 };
const barrymore2013 = { gross: 8642377, performances: 159, attendance: 118552 };
const mixed = { gross: 14258010, performances: 159, attendance: 118552 };
const disk = { preferIncomingOnTie: true };

test('two productions of one title, either arrival order, give one whole row', () => {
  assert.deepEqual(pickAllTimeRow(pickAllTimeRow(undefined, longacre2022), barrymore2013), longacre2022);
  assert.deepEqual(pickAllTimeRow(pickAllTimeRow(undefined, barrymore2013), longacre2022), longacre2022);
});

test('a stored mixed row is repaired by the same row seen again, lower counts included', () => {
  assert.deepEqual(pickAllTimeRow(mixed, longacre2022, disk), longacre2022);
  assert.deepEqual(pickAllTimeRow({ ...mixed, gross: 14258011 }, longacre2022, disk), longacre2022);
});

test('a single year or a partial page never lowers a lifetime total', () => {
  const lifetime = { gross: 1100000000, performances: 4000, attendance: 5000000 };
  const oneSeason = { gross: 40000000, performances: 200, attendance: 260000 };
  assert.deepEqual(pickAllTimeRow(lifetime, oneSeason, disk), lifetime);
  assert.deepEqual(pickAllTimeRow(lifetime, barrymore2013, disk), lifetime);
  assert.deepEqual(pickAllTimeRow(oneSeason, lifetime, disk), lifetime);
});

test('a multi-season or transferred title follows its largest (lifetime) row, stably', () => {
  const older = { gross: 30000000, performances: 300, attendance: 250000 };
  const newer = { gross: 33000000, performances: 340, attendance: 280000 };
  const once = pickAllTimeRow(older, newer, disk);
  assert.deepEqual(once, newer);
  assert.deepEqual(pickAllTimeRow(once, newer, disk), newer);
});

test('inside one run a tie keeps the first page read', () => {
  assert.deepEqual(pickAllTimeRow(longacre2022, { ...longacre2022, performances: 79 }), longacre2022);
});

test('missing figures never blank what is held', () => {
  const empty = { gross: null, performances: null, attendance: null };
  assert.deepEqual(pickAllTimeRow(longacre2022, empty, disk), longacre2022);
  assert.deepEqual(pickAllTimeRow(empty, longacre2022, disk), longacre2022);
  assert.deepEqual(pickAllTimeRow(longacre2022, { gross: 15000000, performances: null, attendance: 100000 }, disk),
    { gross: 15000000, performances: 98, attendance: 100000 });
});

test('the scraper merges through pickAllTimeRow, not per column', () => {
  const src = readFileSync(new URL('../../scripts/scrape-alltime.ts', import.meta.url), 'utf8');
  assert.match(src, /allMatches\.set\(slug, pickAllTimeRow\(existing, stats\)\)/);
  assert.match(src, /pickAllTimeRow\(existingAllTime, stats, \{ preferIncomingOnTie: true \}\)/);
  assert.doesNotMatch(src, /Math\.max\(\s*(stats|existing)/);
});

const production = (slug, previewsStartDate, openingDate, closingDate) =>
  ({ slug, title: 'Macbeth', category: 'broadway', previewsStartDate, openingDate, closingDate });
const macbeths = [
  production('macbeth-1981', '1981-01-14', '1981-01-22', '1981-03-08'),
  production('barrymore-2013', '2013-04-07', '2013-04-21', '2013-07-14'),
  production('macbeth-2022', '2022-03-29', '2022-04-28', '2022-07-10'),
];
// Fictional even split of the run's gross over its 15 weeks (first week ending 2022-04-03).
const history = { weeks: {} };
for (let i = 0; i < 15; i++) {
  const week = new Date(Date.UTC(2022, 3, 3 + 7 * i)).toISOString().slice(0, 10);
  // One week has no row (cancelled), as in the real history.
  history.weeks[week] = i === 1 ? {} : { 'macbeth-2022': { gross: 1018429.29, performances: 7, attendance: 6868 } };
}

test('the winning row lands on the run whose weekly rows add up to it, not the closest length', () => {
  const stored = { 'macbeth-1981': { allTime: { ...longacre2022 } }, 'macbeth-2022': { allTime: { ...mixed } } };
  applyAllTimeAttribution(stored, macbeths, { history, now: new Date('2026-12-30') });
  assert.deepEqual(stored['macbeth-2022'].allTime, longacre2022);
  assert.equal(stored['macbeth-1981'].allTime.gross, null);
  assert.equal(stored['barrymore-2013']?.allTime?.gross ?? null, null);
});

const run = (target, source) => {
  const rows = { 'macbeth-1981': { allTime: { ...source } } };
  if (target) rows['macbeth-2022'] = { allTime: { ...target } };
  applyAllTimeAttribution(rows, macbeths, { history, now: new Date('2026-12-30') });
  return rows['macbeth-2022'].allTime;
};

test('a larger total over several runs does not beat the proven row', () => {
  assert.deepEqual(run({ gross: 15000000, performances: 120, attendance: 110000 }, longacre2022), longacre2022);
});

test('a stale copy with another run\'s counts does not overwrite the better row', () => {
  assert.deepEqual(run(longacre2022, mixed), longacre2022);
});

test('counts the proven run could not play are replaced, not cleared', () => {
  const got = run(null, { gross: 14258010, performances: 181, attendance: 156964 });
  assert.equal(got.gross, 14258010);
  assert.equal(got.performances, 98);
});
