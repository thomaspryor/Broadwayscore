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

test('index size cap with the real schedule file, and the index stays inside the horizon', () => {
  const sched = JSON.parse(readFileSync(new URL('../../data/show-schedules.json', import.meta.url))).shows;
  // Every scheduled show, as if all were running: a worst case for size.
  const shows = Object.keys(sched).map((id) => open(id));
  // Start at the schedule file's own current Monday so the days measured always hold real weeks.
  const from = JSON.parse(readFileSync(new URL('../../data/show-schedules.json', import.meta.url))).currentMonday.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  const ttWorst = JSON.parse(readFileSync(new URL('../../data/todaytix-showtimes.json', import.meta.url))).shows;
  const idx = W.buildIndex(shows, (id) => sched[id], from, (id) => ttWorst[id] && ttWorst[id].showtimes);
  assert.ok(W.indexBytes(idx) <= W.INDEX_MAX_BYTES, `index is ${W.indexBytes(idx)} bytes, cap ${W.INDEX_MAX_BYTES}`);
  assert.ok(idx.last <= W.addDays(from, W.HORIZON_DAYS));
  assert.ok(Object.values(idx.days).some((d) => d.p.length > 0), 'index holds real performances');
  // The page's own set (Broadway + Off-Broadway, open or previews) is far smaller.
  let all;
  try { all = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url))); } catch { return; }
  const list = Array.isArray(all) ? all : all.shows;
  const real = list.filter((s) => (s.category === 'broadway' || s.category === 'off-broadway') && (s.status === 'open' || s.status === 'previews'));
  const ttAll = JSON.parse(readFileSync(new URL('../../data/todaytix-showtimes.json', import.meta.url))).shows;
  const ri = W.buildIndex(real, (id) => sched[id], from, (id) => ttAll[id] && ttAll[id].showtimes);
  assert.ok(W.indexBytes(ri) <= 120 * 1024, `page index is ${W.indexBytes(ri)} bytes`);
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

test('real data: dropping the whole schedule file keeps the same shows on the same days', () => {
  const sched = JSON.parse(readFileSync(new URL('../../data/show-schedules.json', import.meta.url))).shows;
  const tts = JSON.parse(readFileSync(new URL('../../data/todaytix-showtimes.json', import.meta.url))).shows;
  const shows = Object.keys(tts).filter((id) => sched[id]).map((id) => open(id));
  assert.ok(shows.length > 20, 'ticket listings and schedules overlap on real shows');
  const from = W.nyToday(new Date());
  const getTT = (id) => tts[id] && tts[id].showtimes;
  const withS = W.buildIndex(shows, (id) => sched[id], from, getTT);
  const withoutS = W.buildIndex(shows, () => undefined, from, getTT);
  // Past a show's last listed day the schedule may still add a day, which is the fallback working, so compare inside the listings.
  const range = (id) => { const k = Object.keys(tts[id].showtimes).sort(); return [k[0], k[k.length - 1]]; };
  const inside = (id, day) => { const [lo, hi] = range(id); return day >= lo && day <= hi; };
  // The schedule may add a slot the listings dropped, or a day past them; it never removes a listed performance.
  const rows = (idx, day) => new Map(W.playingOn(idx, day).playing.filter((p) => inside(p.id, day)).map((p) => [p.id, `${p.m ? 'm' : ''}${p.e ? 'e' : ''}`]));
  let checked = 0;
  for (let d = from; d <= W.addDays(from, 60); d = W.addDays(d, 1)) {
    const a = rows(withoutS, d);
    const bb = rows(withS, d);
    for (const [id, f] of a) assert.ok(bb.has(id) && [...f].every((c) => bb.get(id).includes(c)), `${id} on ${d}`);
    if (a.size) checked += 1;
  }
  assert.ok(checked > 30, 'real days with performances were compared');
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
