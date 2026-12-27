/**
 * BRO-9116 Round 1: the app's theater and tour-city files (src/lib/mobile-places.ts).
 * Calls the real builders (CLAUDE.md rule 15) on fixture shows: no data files are read.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildTheatersMobile, buildToursMobile, theaterRowNote, theaterRowOrder, stopDates, tourStopNote, theaterKey, theaterPath,
  PLACES_MOBILE_VERSION, type TheaterLike, type PlaceRowOf,
} from '../../src/lib/mobile-places';
import type { RowShow } from '../../src/lib/mobile-collections';

// The real row builder (mobile-collections' collectionRow) reads site data, so
// the builders take it as input; this stand-in keeps id, title and note.
const rowOf: PlaceRowOf = (s, note) => [s.id, s.title, null, null, note];

const show = (id: string, o: Partial<RowShow> = {}): RowShow => ({ id, title: id.toUpperCase(), status: 'closed', ...o } as RowShow);
const GEN = '2026-12-11T00:00:00.000Z';

test('theaterRowNote: now playing, previews, opens date, run years', () => {
  assert.equal(theaterRowNote(show('a', { status: 'open' })), 'Now playing');
  assert.equal(theaterRowNote(show('a', { status: 'previews' })), 'In previews');
  assert.match(theaterRowNote(show('a', { status: 'upcoming', openingDate: '2027-04-12' }))!, /^Opens Apr 1[12], 2027$/);
  assert.equal(theaterRowNote(show('a', { status: 'upcoming' })), 'Coming soon');
  assert.equal(theaterRowNote(show('a', { openingDate: '1988-01-26', closingDate: '2023-04-16' })), '1988–2023');
  assert.equal(theaterRowNote(show('a', { openingDate: '2026-03-01', closingDate: '2026-05-01' })), '2026');
  assert.equal(theaterRowNote(show('a', {})), null);
});

test('theaterRowOrder: playing, then coming, then past runs newest first', () => {
  const order = theaterRowOrder([
    show('old', { openingDate: '1990-01-01' }),
    show('soon', { status: 'upcoming', openingDate: '2027-01-01' }),
    show('newer', { openingDate: '2020-01-01' }),
    show('now', { status: 'open', openingDate: '2025-01-01' }),
  ]).map(s => s.id);
  assert.deepEqual(order, ['now', 'soon', 'newer', 'old']);
});

test('buildTheatersMobile: one file per house per group, header, index sorted A-Z with what is playing', () => {
  const t = (name: string, slug: string, shows: RowShow[], extra: Partial<TheaterLike> = {}): TheaterLike => ({ name, slug, allShows: shows, ...extra });
  const b = buildTheatersMobile({
    generatedAt: GEN,
    rowOf,
    theaterPhoto: (g, th) => (g === 'broadway' && th.images?.exterior ? `/images/theaters/${th.slug}.jpg` : null),
    groups: [
      { group: 'broadway', theaters: [t('Majestic Theatre', 'majestic-theatre', [show('phantom', { openingDate: '1988-01-26', closingDate: '2023-04-16' }), show('purple', { status: 'open' })], { address: '245 W 44th St', capacity: 1645, yearBuilt: 1927, images: { exterior: 'x', attribution: 'Wikimedia' } })] },
      { group: 'west-end', theaters: [t('Apollo Victoria', 'apollo-victoria', [show('wicked-we', { status: 'open' })])] },
      { group: 'off-broadway', theaters: [t('Majestic Theatre', 'majestic-theatre', [])] },
    ],
  });
  assert.deepEqual([...b.files.keys()].sort(), ['b-majestic-theatre', 'ob-majestic-theatre', 'we-apollo-victoria']);
  const m = b.files.get('b-majestic-theatre')!;
  assert.equal(m.v, PLACES_MOBILE_VERSION);
  assert.equal(m.kind, 'theater');
  assert.equal(m.market, 'nyc');
  assert.deepEqual(m.place, { path: '/theater/majestic-theatre', address: '245 W 44th St', capacity: 1645, yearBuilt: 1927, img: '/images/theaters/majestic-theatre.jpg', credit: 'Wikimedia' });
  assert.deepEqual(m.rows.map(r => [r[0], r[4]]), [['purple', 'Now playing'], ['phantom', '1988–2023']]);
  assert.equal(b.files.get('we-apollo-victoria')!.market, 'london');
  assert.equal(b.files.get('we-apollo-victoria')!.place.path, '/west-end/theater/apollo-victoria');
  assert.deepEqual(b.index.places.map(p => [p.slug, p.sub]), [['we-apollo-victoria', 'WICKED-WE'], ['b-majestic-theatre', 'PURPLE'], ['ob-majestic-theatre', null]]);
});

test('theater keys and web paths per group', () => {
  assert.equal(theaterKey('off-broadway', 'x'), 'ob-x');
  assert.equal(theaterPath('off-broadway', 'x'), '/off-broadway/theater/x');
  assert.equal(theaterPath('broadway', 'x'), '/theater/x');
});

test('stopDates: one day, same month, across months, across years; no time-zone drift', () => {
  assert.equal(stopDates('2026-03-03', null), 'Mar 3, 2026');
  assert.equal(stopDates('2026-03-03', '2026-03-03'), 'Mar 3, 2026');
  assert.equal(stopDates('2026-01-06', '2026-01-18'), 'Jan 6 – 18, 2026');
  assert.equal(stopDates('2026-11-09', '2026-12-20'), 'Nov 9 – Dec 20, 2026');
  assert.equal(stopDates('2026-12-21', '2027-01-03'), 'Dec 21, 2026 – Jan 3, 2027');
  assert.equal(stopDates(null, '2026-01-01'), null);
  assert.equal(tourStopNote({ venue: 'Boston Opera House', start: '2026-01-06', end: '2026-01-18' }), 'Boston Opera House · Jan 6 – 18, 2026');
  assert.equal(tourStopNote({ venue: null, start: null, end: null }), null);
});

test('buildToursMobile: past stops dropped, date order, busiest city first', () => {
  const b = buildToursMobile({
    generatedAt: GEN,
    rowOf,
    today: '2026-12-11',
    cities: [
      { slug: 'boston-ma', city: 'Boston, MA', upcomingListed: 1, stops: [
        { venue: 'Colonial', start: '2027-01-05', end: '2027-01-10', show: show('b') },
        { venue: 'Colonial', start: '2026-12-01', end: '2026-12-20', show: show('a') },
        { venue: 'Colonial', start: '2026-10-01', end: '2026-10-05', show: show('gone') },
      ] },
      { slug: 'akron-oh', city: 'Akron, OH', upcomingListed: 0, stops: [] },
    ],
  });
  const boston = b.files.get('boston-ma')!;
  assert.deepEqual(boston.rows.map(r => r[0]), ['a', 'b']);
  assert.equal(boston.place.path, '/tours/boston-ma');
  assert.deepEqual(b.index.places.map(p => [p.slug, p.count, p.sub]), [['boston-ma', 2, '2 stops coming'], ['akron-oh', 0, 'No stops booked yet']]);
});

test('theaters/ and tours/ are gitignored build outputs named in the worktree cleanup registry', () => {
  const ROOT = path.join(__dirname, '..', '..');
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split('\n');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PREBUILD_OUTPUTS } = require('../../scripts/lib/worktree-ignored-inputs.js');
  for (const p of ['public/data/theaters/', 'public/data/tours/']) {
    assert.ok(ignore.includes(p), `.gitignore lacks ${p}`);
    assert.equal(PREBUILD_OUTPUTS[p], 'scripts/generate-mobile-collections.js');
  }
});
