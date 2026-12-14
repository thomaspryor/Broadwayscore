// Tests for the weekly volunteer review sheet diff (scripts/lib/weekly-review-sheet.js).
// The sheet is read by a volunteer who fixes show data from it, so a wrong row
// (a closed show, a reordered cast list, a West End show) wastes her time.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  diffShows, thinListings, hasDirector, THIN_HEADER, HEADER, changedFields, formatDate, people, assertSaneBaseline, parseSince, scrubSecrets,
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
  // Built at runtime so the secret scanner (gitleaks generic-api-key) does not read a fake literal as a leak.
  const token = ['ghp', 'SECRET123'].join('_');
  const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
  const text = `fatal: https://x-access-token:${token}@github.com/x failed; token ${token}; AUTHORIZATION: basic ${b64}; https://x-access-token:otherform@github.com`;
  const out = scrubSecrets(text, token);
  assert.ok(!out.includes(token) && !out.includes(b64) && !out.includes('otherform'), out);
});

// --- thin listings (the volunteer's separate "Thin listings" tab) ---

const fullCast = ['A', 'B', 'C', 'D'].map((n) => ({ name: `${n} Person`, role: 'Role' }));
const fullTeam = [{ name: 'T One', role: 'Director' }, { name: 'T Two', role: 'Book' }, { name: 'T Three', role: 'Music' }];

test('thinListings: a fully listed show is not listed, a thin one says exactly what is thin', () => {
  const ok = show({ id: 'ok', title: 'Fine', cast: fullCast, creativeTeam: fullTeam });
  const thin = show({ id: 'thin', title: 'Sparse', slug: 'sparse', cast: [{ name: 'Solo', role: 'Lead' }], creativeTeam: [] });
  const { rows, counts } = thinListings([ok, thin]);
  assert.equal(counts.thin, 1);
  assert.equal(rows[0][0], 'Sparse');
  assert.equal(rows[0][2], 'Thin listing: only 1 cast listed, no director listed, no creative team listed');
  assert.equal(rows[0][6], 'The site lists 1 cast and 0 creative team members. Can you add anyone missing, with a source?');
  assert.equal(rows[0][7], false);
});

test('thinListings: only open and in-previews Broadway / Off-Broadway shows are checked', () => {
  const bare = { cast: [], creativeTeam: [] };
  const rows = thinListings([
    show({ id: 'a', title: 'Closed', status: 'closed', ...bare }),
    show({ id: 'b', title: 'Upcoming', status: 'upcoming', ...bare }),
    show({ id: 'c', title: 'Announced', status: 'announced', ...bare }),
    show({ id: 'd', title: 'WestEnd', category: 'west-end', ...bare }),
    show({ id: 'e', title: 'Local', localOnly: true, ...bare }),
    show({ id: 'f', title: 'Previews', status: 'previews', ...bare }),
    show({ id: 'g', title: 'OffBway', category: 'off-broadway', ...bare }),
  ]).rows.map((r) => r[0]);
  assert.deepEqual(rows, ['Previews', 'OffBway']);
});

test('thinListings: a music or casting director does not count as the show director', () => {
  assert.equal(hasDirector({ creativeTeam: [{ name: 'M', role: 'Music Director' }, { name: 'C', role: 'Casting Director' }] }), false);
  assert.equal(hasDirector({ creativeTeam: [{ name: 'M', role: 'Associate Director' }] }), false);
  assert.equal(hasDirector({ creativeTeam: [{ name: 'D', role: 'Director' }] }), true);
  assert.equal(hasDirector({ creativeTeam: [{ name: 'D', role: 'Co-Director' }] }), true);
  assert.equal(hasDirector({}), false);
});

test('thinListings: Broadway first, then previews before open, then the sparsest first, and the cap is reported', () => {
  const bare = { cast: [], creativeTeam: [] };
  const list = [
    show({ id: 'ob', title: 'Zed', category: 'off-broadway', ...bare }),
    show({ id: 'bo', title: 'Open', status: 'open', ...bare }),
    show({ id: 'bp', title: 'Previews', status: 'previews', ...bare }),
    show({ id: 'bs', title: 'Sparser', status: 'previews', cast: [{ name: 'S', role: 'x' }], creativeTeam: [] }),
  ];
  const { rows, counts } = thinListings(list, { max: 3 });
  assert.deepEqual(rows.map((r) => r[0]), ['Previews', 'Sparser', 'Open']);
  assert.deepEqual(counts, { thin: 4, shown: 3, overflow: 1 });
});

test('thinListings: a combined or odd director credit is read part by part', () => {
  const d = (role, name = 'N') => hasDirector({ creativeTeam: [{ name, role }] });
  assert.equal(d('Writer & Director'), true);
  assert.equal(d('Director / Music Director'), true);
  assert.equal(d('Creator, Director, Choreographer'), true);
  assert.equal(d('Movement Director'), false);
  assert.equal(d('Fight Director'), false);
  assert.equal(d('Intimacy Director'), false);
  assert.equal(d('Dialect Coach'), false);
  assert.equal(d('Dialect Director & Director'), true);
  assert.equal(d('Music Direction'), false);
  assert.equal(d('Music Supervision & Direction'), false);
  assert.equal(d('Director', ''), false, 'a credit with no name does not count');
});

test('thinListings: missing cast or creativeTeam fields count as zero, and the title breaks ties', () => {
  const { rows } = thinListings([
    show({ id: 'z', title: 'Zebra' }),
    show({ id: 'a', title: 'Apple', cast: undefined, creativeTeam: undefined }),
  ]);
  assert.deepEqual(rows.map((r) => r[0]), ['Apple', 'Zebra']);
  assert.match(rows[0][2], /^Thin listing: no cast listed, no director listed, no creative team listed$/);
});

test('thinListings: an empty or missing shows list is refused, not turned into an empty tab', () => {
  assert.throws(() => thinListings([]), /no shows array/);
  assert.throws(() => thinListings(undefined), /no shows array/);
});

test('THIN_HEADER only renames column C', () => {
  assert.equal(THIN_HEADER[2], 'What looks thin');
  assert.deepEqual(THIN_HEADER.filter((_, i) => i !== 2), HEADER.filter((_, i) => i !== 2));
});
