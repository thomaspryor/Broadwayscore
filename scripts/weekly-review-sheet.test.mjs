// Tests for the weekly volunteer review sheet diff (scripts/lib/weekly-review-sheet.js).
// The sheet is read by a volunteer who fixes show data from it, so a wrong row
// (a closed show, a reordered cast list, a West End show) wastes her time.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  diffShows, changedFields, formatDate, people, assertSaneBaseline, parseSince, scrubSecrets,
} = require('./lib/weekly-review-sheet.js');

const show = (over = {}) => ({
  id: 'x-2026', slug: 'x', title: 'X', category: 'broadway', status: 'open',
  venue: 'Hudson Theatre', previewsStartDate: '2027-02-23', openingDate: null, closingDate: null,
  cast: [{ name: 'A One', role: 'Lead' }, { name: 'B Two', role: 'Second' }],
  creativeTeam: [{ name: 'C Three', role: 'Director' }],
  ...over,
});

test('new Broadway show with no cast gets the "add them if announced" prompt', () => {
  const { rows, counts } = diffShows([], [show({ cast: [], creativeTeam: [], status: 'upcoming', title: 'Birthright', slug: 'birthright' })]);
  assert.equal(counts.added, 1);
  assert.deepEqual(rows[0].slice(0, 7), [
    'Birthright', 'https://broadwayscorecard.com/show/birthright', 'New show', 'Broadway',
    'Hudson Theatre', 'Feb 23, 2027', 'No cast or creative team yet. Add them if announced.',
  ]);
  assert.equal(rows[0][7], false);
});

test('new closed show is flagged as an older archive addition', () => {
  const { rows } = diffShows([], [show({ status: 'closed', category: 'off-broadway' })]);
  assert.equal(rows[0][3], 'Off-Broadway');
  assert.match(rows[0][6], /Older show added to the archive/);
});

test('West End, regional and local-only shows never appear', () => {
  const { rows } = diffShows([], [
    show({ id: 'a', category: 'west-end' }),
    show({ id: 'b', category: 'regional' }),
    show({ id: 'c', localOnly: true }),
    show({ id: 'd', _devOnly: true }),
  ]);
  assert.equal(rows.length, 0);
});

test('reordering or re-casing the cast is not a change', () => {
  const before = show();
  const after = show({ cast: [{ name: 'b two', role: 'second' }, { name: 'A One', role: 'Lead' }] });
  assert.deepEqual(changedFields(before, after), []);
  assert.equal(diffShows([before], [after]).rows.length, 0);
});

test('real edits are named, joined with "and" in the question', () => {
  const before = show();
  const after = show({ cast: [{ name: 'Z New', role: 'Lead' }], closingDate: '2027-05-01', venue: 'Booth Theatre' });
  const { rows } = diffShows([before], [after]);
  assert.equal(rows[0][2], 'Updated: cast, closing date, theater');
  assert.equal(rows[0][6], 'Does the cast and closing date and theater look right and current?');
});

test('closed shows are not listed as updates, even when their data changed', () => {
  const before = show({ status: 'closed' });
  const after = show({ status: 'closed', cast: [] });
  assert.equal(diffShows([before], [after]).rows.length, 0);
});

test('update list is capped and the overflow is reported, never dropped silently', () => {
  const before = Array.from({ length: 5 }, (_, i) => show({ id: `s${i}`, title: `S${i}` }));
  const after = before.map((s) => ({ ...s, closingDate: '2027-01-01' }));
  const { rows, counts } = diffShows(before, after, { maxUpdates: 3 });
  assert.equal(rows.length, 3);
  assert.deepEqual([counts.updated, counts.updatedShown, counts.updatedOverflow], [5, 3, 2]);
});

test('dates render like the example sheet and missing ones say Not announced', () => {
  assert.equal(formatDate('1996-10-23'), 'Oct 23, 1996');
  assert.equal(formatDate('2027-02-05'), 'Feb 5, 2027');
  assert.equal(formatDate(null), 'Not announced');
});

test('a moved first preview date is a change, since it is the date the sheet shows', () => {
  const before = show({ previewsStartDate: '2027-01-10' });
  const after = show({ previewsStartDate: '2027-01-17' });
  assert.deepEqual(changedFields(before, after), ['first preview date']);
});

test('extra spaces and case in a name are not a cast change', () => {
  assert.deepEqual(people([{ name: 'Ann  Lee ', role: 'Lead' }]), people([{ name: 'ann lee', role: 'LEAD' }]));
});

test('a show that moves from West End onto the Broadway list is new to the volunteer', () => {
  const before = show({ category: 'west-end' });
  const after = show({ category: 'broadway' });
  const { rows, counts } = diffShows([before], [after]);
  assert.equal(counts.added, 1);
  assert.equal(rows[0][2], 'New show');
});

test('maxUpdates of 0 caps to zero instead of silently falling back to the default', () => {
  const before = [show({ id: 'a' })];
  const after = [show({ id: 'a', closingDate: '2027-01-01' })];
  const { rows, counts } = diffShows(before, after, { maxUpdates: 0 });
  assert.equal(rows.length, 0);
  assert.equal(counts.updatedOverflow, 1);
});

test('an empty, missing or tiny baseline is refused instead of calling every show new', () => {
  const now = Array.from({ length: 10 }, (_, i) => show({ id: `s${i}` }));
  assert.throws(() => assertSaneBaseline(undefined, now), /no shows array/);
  assert.throws(() => assertSaneBaseline([], now), /no shows array/);
  assert.throws(() => assertSaneBaseline(now.slice(0, 3), now), /bad snapshot/);
  assert.doesNotThrow(() => assertSaneBaseline(now.slice(0, 8), now));
});

test('--since takes a date or a UTC timestamp and rejects the future and junk', () => {
  const now = Date.parse('2026-12-11T20:00:00Z');
  assert.equal(parseSince('2026-12-09', now), Date.parse('2026-12-09T00:00:00Z'));
  assert.equal(parseSince('2026-12-11T19:54:52Z', now), Date.parse('2026-12-11T19:54:52Z'));
  assert.equal(parseSince('2026-12-11T19:54:52.741Z', now), Date.parse('2026-12-11T19:54:52.741Z'));
  assert.equal(parseSince('2026-12-12', now), null);
  assert.equal(parseSince('last week', now), null);
  assert.equal(parseSince(undefined, now), null);
});

test('the token never survives scrubbing, in plain, URL or header form', () => {
  const token = 'ghp_SECRET123';
  const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
  const text = `fatal: https://x-access-token:${token}@github.com/x failed; token ${token}; AUTHORIZATION: basic ${b64}; https://x-access-token:otherform@github.com`;
  const out = scrubSecrets(text, token);
  assert.ok(!out.includes(token) && !out.includes(b64) && !out.includes('otherform'), out);
});
