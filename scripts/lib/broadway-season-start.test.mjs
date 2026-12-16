// BRO-9451: the site's one Broadway season rule (the Broadway League season,
// starting Memorial Day). Owner decision 2026-12-15.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const r = require('./broadway-season-start.js');

test('memorialDayIso is the last Monday in May', () => {
  assert.equal(r.memorialDayIso(2024), '2024-05-27');
  assert.equal(r.memorialDayIso(2025), '2025-05-26');
  assert.equal(r.memorialDayIso(2026), '2026-05-25');
  assert.equal(r.memorialDayIso(2027), '2027-05-31');
  assert.equal(r.memorialDayIso(2021), '2021-05-31');
});

test('seasonOf: Memorial Day starts the new season, the day before ends the old one', () => {
  assert.equal(r.seasonOf('2025-05-26'), '2025-2026');
  assert.equal(r.seasonOf('2025-05-25'), '2024-2025');
  assert.equal(r.seasonOf('2027-05-30'), '2026-2027');
  assert.equal(r.seasonOf('2027-05-31'), '2027-2028');
});

test('seasonOf: June openings belong to the season that started that Memorial Day (not July 1)', () => {
  // Call Me Izzy opened 2025-06-12: 2025-26 under the League season.
  assert.equal(r.seasonOf('2025-06-12'), '2025-2026');
  assert.equal(r.seasonOf('2025-06-30'), '2025-2026');
  assert.equal(r.seasonOf('2025-07-01'), '2025-2026');
  assert.equal(r.seasonOf('2026-01-15'), '2025-2026');
});

test('seasonOf reads date text, not local time, and handles bad input', () => {
  assert.equal(r.seasonOf('2025-05-26T00:00:00.000Z'), '2025-2026');
  assert.equal(r.seasonOf(new Date(2025, 4, 26)), '2025-2026');
  assert.equal(r.seasonOf(null), null);
  assert.equal(r.seasonOf(''), null);
  assert.equal(r.seasonOf('nope'), null);
  assert.equal(r.seasonOf('2025-13-01'), null);
});

test('seasonEndIso is the day before the next Memorial Day', () => {
  assert.equal(r.seasonStartIso(2025), '2025-05-26');
  assert.equal(r.seasonEndIso(2025), '2026-05-24');
  assert.equal(r.seasonEndIso(2026), '2027-05-30');
});
