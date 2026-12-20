// BRO-9645: section selection for /browse/new-this-week. Run: node --test tests/unit/new-this-week.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { selectNewThisWeek, shiftDay, medianDay, dayOf, reviewDaysByShow, SECTION_CAP } = require('../../src/lib/new-this-week.js');

const TODAY = '2026-12-20';
const show = (id, o = {}) => ({ id, status: 'open', openingDate: '2026-01-01', closingDate: null, discoveredAt: null, scored: true, reviewCount: 10, ...o });
const days = (...d) => d;
const sel = (shows, rd = new Map(), today = TODAY) => selectNewThisWeek(shows, rd, today);

test('shiftDay crosses month and year edges', () => {
  assert.equal(shiftDay('2026-12-20', -7), '2026-12-13');
  assert.equal(shiftDay('2027-01-03', -7), '2026-12-27');
  assert.equal(shiftDay('2026-12-20', 14), '2027-01-03');
  assert.equal(shiftDay('2028-03-01', -1), '2028-02-29');
});

test('window is seven calendar days: today and the six before it', () => {
  const r = sel([show('in-edge', { openingDate: '2026-12-14' }), show('today', { openingDate: '2026-12-20' }), show('old', { openingDate: '2026-12-13' }), show('future', { openingDate: '2026-12-21' })]);
  assert.deepEqual(r.opened.sort(), ['in-edge', 'today']);
  assert.equal(r.weekStart, '2026-12-14');
  assert.equal(r.closingEnd, '2027-01-03');
});

test('New reviews in: median review day inside the window, scored shows only, most reviewed first', () => {
  const rd = new Map([
    ['fresh-big', days('2026-12-15', '2026-12-16', '2026-12-17')],
    ['fresh-small', days('2026-12-16', '2026-12-18')],
    ['old-score', days('2026-10-01', '2026-10-02', '2026-12-18')], // median is October
    ['unscored', days('2026-12-16')],
    ['no-dates', days()],
  ]);
  const r = sel([
    show('fresh-small', { reviewCount: 3 }), show('fresh-big', { reviewCount: 30 }),
    show('old-score'), show('unscored', { scored: false }), show('no-dates'), show('never-reviewed'),
  ], rd);
  assert.deepEqual(r.newReviews, ['fresh-big', 'fresh-small']);
});

test('Opened excludes a show already under New reviews in, only status open, newest first', () => {
  const rd = new Map([['a', days('2026-12-17')]]);
  const r = sel([
    show('a', { openingDate: '2026-12-16' }), // repeated from section 1, so dropped here
    show('b', { openingDate: '2026-12-15' }), show('c', { openingDate: '2026-12-18' }),
    show('prev', { status: 'previews', openingDate: '2026-12-18' }),
  ], rd);
  assert.deepEqual(r.newReviews, ['a']);
  assert.deepEqual(r.opened, ['c', 'b']);
});

test('New on the site: discoveredAt in window, not closed, soonest opening first, undated last', () => {
  const r = sel([
    show('x', { status: 'upcoming', openingDate: '2027-03-01', discoveredAt: '2026-12-15T04:20:16.453Z' }),
    show('y', { status: 'upcoming', openingDate: '', discoveredAt: '2026-12-17T18:58:28.793Z' }),
    show('z', { status: 'upcoming', openingDate: '2027-01-10', discoveredAt: '2026-12-20T00:00:00Z' }),
    show('closed', { status: 'closed', discoveredAt: '2026-12-18T00:00:00Z' }),
    show('too-old', { status: 'upcoming', discoveredAt: '2026-12-13T12:00:00Z' }),
    show('none', { status: 'upcoming', discoveredAt: null }),
    show('junk', { status: 'upcoming', discoveredAt: 'garbage' }),
  ]);
  assert.deepEqual(r.added, ['z', 'x', 'y']);
});

test('Closing soon: open or previews, today to +14 days, best known five, soonest first', () => {
  const r = sel([
    show('late', { closingDate: '2027-01-03', reviewCount: 50 }), show('soon', { closingDate: '2026-12-21' }),
    show('today', { closingDate: '2026-12-20' }), show('beyond', { closingDate: '2027-01-04' }),
    show('past', { closingDate: '2026-12-19' }), show('closed', { status: 'closed', closingDate: '2026-12-25' }),
    show('upcoming', { status: 'upcoming', closingDate: '2026-12-25' }), show('prev', { status: 'previews', closingDate: '2026-12-30' }),
  ]);
  assert.deepEqual(r.closing, ['today', 'soon', 'prev', 'late']);
});

test('each section is capped; the cap keeps the most reviewed, the list stays date ordered', () => {
  const many = Array.from({ length: 9 }, (_, i) => show(`s${i}`, { closingDate: `2026-12-${String(21 + i).padStart(2, '0')}`, reviewCount: i }));
  const r = sel(many);
  assert.equal(r.closing.length, SECTION_CAP);
  assert.deepEqual(r.closing, ['s4', 's5', 's6', 's7', 's8']);
});

test('a scored show outranks a bigger unscored one in the capped sections', () => {
  const r = selectNewThisWeek([
    show('unscored-big', { scored: false, reviewCount: 90, closingDate: '2026-12-22' }),
    show('scored', { scored: true, reviewCount: 2, closingDate: '2026-12-23' }),
  ], new Map(), TODAY, 1);
  assert.deepEqual(r.closing, ['scored']);
});

test('nothing in the window returns empty sections, never invented rows', () => {
  const r = sel([show('quiet')]);
  assert.deepEqual([r.newReviews, r.opened, r.added, r.closing], [[], [], [], []]);
});

test('medianDay and reviewDaysByShow skip bad dates', () => {
  assert.equal(medianDay(['2026-12-10', 'x', '2026-12-12T10:00:00Z', '2026-12-14']), '2026-12-12');
  assert.equal(medianDay([]), null);
  const m = reviewDaysByShow([{ showId: 'a', publishDate: '2026-12-01T00:00:00Z' }, { showId: 'a', publishDate: null }, { showId: 'a', publishDate: 'n/a' }, { showId: 'b' }, null]);
  assert.deepEqual([...m.entries()], [['a', ['2026-12-01']]]);
});

test('a show appears in one section only, in priority order', () => {
  const rd = new Map([['both', days('2026-12-17', '2026-12-18')]]);
  const r = sel([
    show('both', { openingDate: '2026-12-16', closingDate: '2026-12-25', discoveredAt: '2026-12-16T12:00:00Z' }),
    show('new-and-closing', { status: 'open', openingDate: '', closingDate: '2026-12-28', discoveredAt: '2026-12-18T12:00:00Z' }),
  ], rd);
  assert.deepEqual(r.newReviews, ['both']);
  assert.deepEqual(r.opened, []);
  assert.deepEqual(r.added, ['new-and-closing']);
  assert.deepEqual(r.closing, []);
  const all = [...r.newReviews, ...r.opened, ...r.added, ...r.closing];
  assert.equal(new Set(all).size, all.length);
});

test('a closed show is never news, even with fresh review dates', () => {
  const r = sel([show('gone', { status: 'closed' })], new Map([['gone', days('2026-12-17')]]));
  assert.deepEqual(r.newReviews, []);
});

test('discoveredAt is a UTC instant: it counts as the New York day it fell on', () => {
  assert.equal(dayOf('2026-12-21T02:00:00.000Z'), '2026-12-20'); // 9pm New York on the 20th
  assert.equal(dayOf('2026-12-13T04:59:00Z'), '2026-12-12');
  assert.equal(dayOf('2026-12-15'), '2026-12-15');
  assert.equal(dayOf(null), null);
  assert.equal(dayOf('garbage'), null);
  const r = sel([show('late', { status: 'upcoming', discoveredAt: '2026-12-21T02:00:00.000Z' })]);
  assert.deepEqual(r.added, ['late']); // a UTC date compare would drop it as tomorrow
});

test('review rows the scorer excludes do not date a score', () => {
  const m = reviewDaysByShow([
    { showId: 'a', publishDate: '2026-12-17' },
    { showId: 'a', publishDate: '2026-12-18', wrongProduction: true },
    { showId: 'a', publishDate: '2026-12-19', wrongShow: true },
    { showId: 'a', publishDate: '2026-12-20', isRoundupArticle: true },
  ]);
  assert.deepEqual(m.get('a'), ['2026-12-17']);
});

test('the real shows.json still carries discoveredAt (the page reads it through a cast)', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const file = new URL('../../data/shows.json', import.meta.url);
  if (!existsSync(file)) return;
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw.shows;
  assert.ok(list.filter(x => typeof x.discoveredAt === 'string').length > 100, 'discoveredAt renamed or dropped: New on the site would go silently empty');
});
