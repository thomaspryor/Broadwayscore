// BRO-9584: the pick-a-date page. Calls the real functions in src/lib/whats-playing.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const W = require('../../src/lib/whats-playing.js');

const wk = (...days) => days; // 7 entries, Monday first
const D = { m: null, e: null };
const open = (id, extra = {}) => ({ id, status: 'open', openingDate: '2026-01-01', ...extra });

// Week of Mon 2026-12-21 (key 20261221): Mon dark, Tue evening, Wed matinee, Thu both, Fri-Sun evening.
const WEEK = wk(D, { m: null, e: '19:00' }, { m: '14:00', e: null }, { m: '14:00', e: '20:00' }, { m: null, e: '20:00' }, { m: null, e: '20:00' }, { m: null, e: '19:00' });
const SCHED = { a: { weeks: { 20261221: WEEK } }, b: { weeks: { 20261221: WEEK } } };
const get = (id) => SCHED[id];

test('New York day rollover: same instant, correct NY date, whatever the machine zone', () => {
  // 03:30 UTC on Dec 20 is 10:30pm Dec 19 in New York (UTC-5).
  assert.equal(W.nyToday(new Date('2026-12-20T03:30:00Z')), '2026-12-19');
  assert.equal(W.nyToday(new Date('2026-12-20T05:00:00Z')), '2026-12-20'); // midnight NY
  // DST: 03:30 UTC on Jul 1 is 11:30pm Jun 30 in New York (UTC-4).
  assert.equal(W.nyToday(new Date('2026-07-01T03:30:00Z')), '2026-06-30');
  // A page built at 11pm NY: the browser at 9am next day reads the next day.
  assert.equal(W.nyToday(new Date('2026-12-20T14:00:00Z')), '2026-12-20');
});

test('day arithmetic ignores DST and month ends; weekday is Monday-first', () => {
  assert.equal(W.addDays('2026-03-07', 1), '2026-03-08');
  assert.equal(W.addDays('2026-03-08', 1), '2026-03-09');
  assert.equal(W.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(W.addDays('2026-12-19', -19), '2026-11-30');
  assert.equal(W.weekdayMonFirst('2026-12-21'), 0);
  assert.equal(W.weekdayMonFirst('2026-12-27'), 6);
  assert.equal(W.mondayKey('2026-12-27'), '20261221');
  const strip = W.stripDays('2026-12-19');
  assert.equal(strip.length, 14);
  assert.equal(strip[0], '2026-12-19');
  assert.equal(strip[13], '2027-01-01');
});

test('matinee / evening / any filter', () => {
  const idx = W.buildIndex([open('a')], get, '2026-12-20');
  // Wed 2026-12-23: matinee only. Thu 12-24: both. Tue 12-22: evening only.
  assert.deepEqual(W.playingOn(idx, '2026-12-23', 'any').playing.map((p) => p.id), ['a']);
  assert.equal(W.playingOn(idx, '2026-12-23', 'm').playing.length, 1);
  assert.equal(W.playingOn(idx, '2026-12-23', 'e').playing.length, 0);
  assert.equal(W.playingOn(idx, '2026-12-22', 'm').playing.length, 0);
  assert.equal(W.playingOn(idx, '2026-12-22', 'e').playing.length, 1);
  assert.equal(W.playingOn(idx, '2026-12-24', 'm').playing.length, 1);
  assert.equal(W.playingOn(idx, '2026-12-24', 'e').playing.length, 1);
});

test('dark day: a covered day with no performance is not listed and not "unposted"', () => {
  const idx = W.buildIndex([open('a')], get, '2026-12-20');
  const r = W.playingOn(idx, '2026-12-21', 'any'); // Monday
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.playing, []);
  assert.deepEqual(r.unposted, []);
});

test('a run date that is not YYYY-MM-DD is ignored, not compared as text', () => {
  assert.equal(W.runsOn({ status: 'open', openingDate: 'Spring 2027', closingDate: '2026' }, '2026-12-24'), true);
  assert.equal(W.runsOn({ status: 'open', openingDate: '2026-12-25' }, '2026-12-24'), false);
});

test('closed-before-date: closing date before the picked day hides the show; the closing day itself still lists', () => {
  const shows = [open('a', { closingDate: '2026-12-23' }), open('b')];
  const idx = W.buildIndex(shows, get, '2026-12-20');
  assert.deepEqual(W.playingOn(idx, '2026-12-23').playing.map((p) => p.id), ['a', 'b']);
  assert.deepEqual(W.playingOn(idx, '2026-12-24').playing.map((p) => p.id), ['b']);
  assert.equal(W.runsOn({ status: 'closed' }, '2026-12-22'), false);
});

test('opens-after-date: first preview after the picked day hides the show; previews count as playing', () => {
  const shows = [
    { id: 'a', status: 'previews', previewsStartDate: '2026-12-24', openingDate: '2027-01-20' },
    open('b'),
  ];
  const idx = W.buildIndex(shows, get, '2026-12-20');
  assert.deepEqual(W.playingOn(idx, '2026-12-23').playing.map((p) => p.id), ['b']);
  assert.deepEqual(W.playingOn(idx, '2026-12-24').playing.map((p) => p.id), ['a', 'b']);
  assert.equal(W.runsOn({ status: 'previews', openingDate: '2027-01-20' }, '2026-12-24'), false);
});

test('date beyond held data says "not posted", it is not an empty list', () => {
  const idx = W.buildIndex([open('a')], get, '2026-12-20');
  assert.equal(idx.last, '2026-12-27');
  assert.equal(W.playingOn(idx, '2026-12-28').status, 'not-posted');
  assert.equal(W.playingOn(idx, '2027-06-01').status, 'not-posted');
  assert.equal(W.playingOn(idx, '2026-12-10').status, 'not-posted'); // before the index starts
  assert.equal(W.playingOn(idx, 'garbage').status, 'not-posted');
});

test('show with no schedule: counted as unposted every running day, never silently dropped', () => {
  const idx = W.buildIndex([open('a'), open('nosched')], get, '2026-12-20');
  const r = W.playingOn(idx, '2026-12-23');
  assert.deepEqual(r.playing.map((p) => p.id), ['a']);
  assert.deepEqual(r.unposted, ['nosched']);
  // A run with no schedule at all cannot make a date look posted.
  const only = W.buildIndex([open('nosched')], get, '2026-12-20');
  assert.equal(W.playingOn(only, '2026-12-23').status, 'not-posted');
});

test('a gap week in the middle of a schedule is unknown, never dark', () => {
  const sched = { g: { weeks: { 20261214: WEEK, 20261228: WEEK } } }; // week of 12-21 missing
  const idx = W.buildIndex([open('g')], (id) => sched[id], '2026-12-15');
  const gap = W.playingOn(idx, '2026-12-23');
  assert.equal(gap.status, 'not-posted'); // n === 0: only this show runs and its week is missing
  assert.equal(W.dayState(sched.g, '2026-12-23').state, 'unknown');
  assert.equal(W.dayState(sched.g, '2026-12-14').state, 'dark'); // Monday of a held week
  assert.equal(W.dayState(sched.g, '2026-12-30').state, 'posted');
});

test('curtain label: formatted and short enough not to wrap a phone card', () => {
  assert.equal(W.curtainLabel('14:00', '20:00'), '2:00 PM and 8:00 PM');
  assert.equal(W.curtainLabel(null, '19:30'), '7:30 PM');
  assert.equal(W.curtainLabel('13:00', '18:30', 'm'), '1:00 PM');
  assert.equal(W.curtainLabel('13:00', '18:30', 'e'), '6:30 PM');
  assert.equal(W.formatTime('00:05'), '12:05 AM');
  assert.equal(W.formatTime('12:00'), '12:00 PM');
  assert.ok(W.curtainLabel('12:30', '10:30').length <= 24);
});

test('curtain label without clock times: Matinee / Evening words, never a blank', () => {
  const N = W.NO_TIME;
  assert.equal(W.curtainLabel(N, N), 'Matinee and evening');
  assert.equal(W.curtainLabel(N, null), 'Matinee');
  assert.equal(W.curtainLabel(null, N), 'Evening');
  assert.equal(W.curtainLabel(N, N, 'm'), 'Matinee');
  assert.equal(W.curtainLabel('14:00', N), '2:00 PM and Evening');
});

test('ticket listings decide who plays; the schedule file only adds clock times (BRO-9584 data plan)', () => {
  const lists = {
    a: { '2026-12-21': {}, '2026-12-22': { e: 1 }, '2026-12-23': { m: 1 }, '2026-12-24': { m: 1, e: 2 }, '2026-12-26': { e: 3 } },
  };
  const getTT = (id) => (lists[id] ? lists[id] : undefined);
  // With the schedule: clock times come from it.
  const withSched = W.buildIndex([open('a')], () => ({ weeks: { 20261221: WEEK } }), '2026-12-20', getTT);
  const r1 = W.playingOn(withSched, '2026-12-24').playing[0];
  assert.deepEqual([r1.m, r1.e], ['14:00', '20:00']);
  // Without it: same shows on the same days, no clock times.
  const noSched = W.buildIndex([open('a')], () => undefined, '2026-12-20', getTT);
  for (const day of ['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-26']) {
    assert.deepEqual(
      W.playingOn(noSched, day).playing.map((p) => [p.id, !!p.m, !!p.e]),
      W.playingOn(withSched, day).playing.map((p) => [p.id, !!p.m, !!p.e]),
      day,
    );
  }
  const r2 = W.playingOn(noSched, '2026-12-24').playing[0];
  assert.equal(W.curtainLabel(r2.m, r2.e), 'Matinee and evening');
  assert.equal(W.playingOn(noSched, '2026-12-23', 'e').playing.length, 0);
  assert.equal(W.playingOn(noSched, '2026-12-22', 'e').playing.length, 1);
  // A listed day with nothing is dark (21st, 25th are inside the listed range): not unposted.
  assert.equal(W.playingOn(W.buildIndex([open('a'), open('b')], () => undefined, '2026-12-20', (id) => lists[id]), '2026-12-25').status, 'ok');
  assert.deepEqual(W.playingOn(noSched, '2026-12-25').unposted, []);
  // Past the last listed day is unknown, so it reads "not posted yet".
  assert.equal(W.playingOn(noSched, '2026-12-27').status, 'not-posted');
  // The schedule can add a slot the listings dropped (sold out), never remove one.
  const sold = W.buildIndex([open('a')], () => ({ weeks: { 20261221: WEEK } }), '2026-12-20', () => ({ '2026-12-22': { e: 1 }, '2026-12-24': { m: 1, e: 2 } }));
  assert.deepEqual(W.playingOn(sold, '2026-12-23').playing.map((p) => [!!p.m, !!p.e]), [[true, false]]);
  assert.equal(W.dayState({ weeks: {} }, '2026-12-23', { '2026-12-22': { e: 1 }, '2026-12-24': { e: 1 } }).state, 'dark');
  // Before the first listed day nothing is known.
  assert.equal(W.dayState(undefined, '2026-12-20', { '2026-12-22': { e: 1 } }).state, 'unknown');
  // The listing reaches further than the weekly schedule did.
  assert.equal(noSched.last, '2026-12-26');
});

test('"whats-playing" stays a static route, never a BROWSE_PAGES key', () => {
  const src = readFileSync(new URL('../../src/config/browse-pages.ts', import.meta.url), 'utf8');
  assert.ok(!/['"]whats-playing['"]\s*:/.test(src));
});

test('the page is reachable: menu link, sitemap entry and llms.txt line all point at it', () => {
  const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
  assert.ok(read('src/components/HamburgerMenu.tsx').includes('href="/browse/whats-playing"'));
  assert.ok(read('src/app/sitemap.ts').includes('/browse/whats-playing'));
  assert.ok(read('src/app/llms.txt/route.ts').includes('/browse/whats-playing'));
  assert.ok(readFileSync(new URL('../../src/app/browse/whats-playing/page.tsx', import.meta.url), 'utf8').includes('WhatsPlayingClient'));
});

test('the date picker stops at the last day a shared link can reopen', () => {
  const today = '2026-12-19';
  const last = W.lastPickableDay(today);
  assert.equal(last, W.addDays(today, W.PICK_HORIZON_DAYS));
  // Every pickable day reopens from its ?day= link; the day after would have reopened as today.
  assert.deepEqual(W.parseDay(last, today, { allowIso: true }), { day: last, kind: 'date' });
  assert.equal(W.parseDay(W.addDays(last, 1), today, { allowIso: true }), null);
  const page = readFileSync(new URL('../../src/components/WhatsPlayingClient.tsx', import.meta.url), 'utf8');
  assert.match(page, /max=\{today \? lastPickableDay\(today\) : undefined\}/, 'the picker carries the same limit');
});

test('a "tonight" phrase starts on evening performances, from a page preset or a ?day= link', () => {
  const today = '2026-12-19';
  assert.equal(W.slotForParsed(W.parseDay('tonight', today, { allowIso: true })), 'e');
  assert.equal(W.slotForParsed(W.parseDay('today', today)), 'any');
  assert.equal(W.slotForParsed(W.parseDay('2026-12-25', today, { allowIso: true })), 'any');
  assert.equal(W.slotForParsed(null), 'any');
  const page = readFileSync(new URL('../../src/components/WhatsPlayingClient.tsx', import.meta.url), 'utf8');
  assert.match(page, /slotForParsed\(wanted\) === 'e'\) setSlot\('e'\)/, 'the page applies it to a ?day= link');
});

// BRO-9793: Tom picked a July 2027 date in December 2026 and the page stayed on today.
test('a pick months past the posted schedules is kept, not dropped', () => {
  const today = '2026-12-22';
  assert.ok(W.PICK_HORIZON_DAYS >= 365, 'a visitor can pick at least a year ahead');
  assert.equal(W.pickedDay('2027-07-10', today), '2027-07-10');
  assert.deepEqual(W.parseDay('2027-07-10', today, { allowIso: true }), { day: '2027-07-10', kind: 'date' });
  assert.deepEqual(W.parseDay('july 10', today), { day: '2027-07-10', kind: 'date' });
  // Browsers that ignore min/max (iPhone Safari) land on the nearest allowed day, never nothing.
  assert.equal(W.pickedDay('2026-12-01', today), today);
  assert.equal(W.pickedDay('2035-01-01', today), W.lastPickableDay(today));
  assert.equal(W.pickedDay('', today), null);
  assert.equal(W.pickedDay('2027-02-30', today), null);
  const page = readFileSync(new URL('../../src/components/WhatsPlayingClient.tsx', import.meta.url), 'utf8');
  assert.match(page, /pickedDay\(e\.target\.value, today\)/, 'the picker routes every value through pickedDay');
});

test('a day past the posted schedules lists the shows scheduled to be running', () => {
  const shows = [
    { id: 'open-ended', status: 'open', openingDate: '2015-08-06' },
    { id: 'closes-spring', status: 'open', openingDate: '2026-10-01', closingDate: '2027-03-01' },
    { id: 'starts-june', status: 'upcoming', previewsStartDate: '2027-06-01' },
    { id: 'starts-august', status: 'upcoming', previewsStartDate: '2027-08-15' },
    { id: 'gone', status: 'closed', openingDate: '2020-01-01' },
  ];
  const index = W.buildIndex(shows, () => undefined, '2026-12-21');
  assert.equal(W.playingOn(index, '2027-07-10').status, 'not-posted');
  assert.deepEqual(W.scheduledOn(shows, '2027-07-10').map(s => s.id), ['open-ended', 'starts-june']);
  assert.deepEqual(W.scheduledOn(shows, 'not a day'), []);
});

test('performances posted a year or more ahead are in the index, up to the last pickable day', () => {
  const today = '2026-12-22';
  const last = W.lastPickableDay(today);
  const shows = [{ id: 'sells-far', status: 'open', openingDate: '2015-08-06' }];
  const listings = { '2026-12-22': { e: 1 }, '2027-07-10': { m: 1, e: 1 }, [last]: { e: 1 } };
  const index = W.buildIndex(shows, () => undefined, W.addDays(today, -1), () => listings);
  assert.deepEqual(W.playingOn(index, '2027-07-10').playing, [{ id: 'sells-far', m: W.NO_TIME, e: W.NO_TIME }]);
  assert.equal(W.playingOn(index, last).playing.length, 1);
});
