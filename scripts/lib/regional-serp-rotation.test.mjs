// Which shows the daily regional review search covers (BRO-6516, BRO-9306, BRO-10446). Class guard: no current show may
// wait longer than a week for its next search, however many reviews it already has.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { pickShows, mergeStamps, isCurrent, localOutletIndex, REST_SLOTS, MAX_SHOWS_PER_RUN } = require('./regional-search-pick.js');
const DAY = 86400000;
const START = new Date('2026-12-14T15:00:00Z');
const day = (n) => new Date(START.getTime() + n * DAY);
const reg = (s) => ({ market: 'regional', venue: 'House, Chicago, IL', status: 'open', openingDate: '2026-12-01', closingDate: '2027-02-28', ...s });
const old = (n) => Array.from({ length: n }, (_, i) => reg({ id: `old-${String(i).padStart(3, '0')}`, status: 'closed', openingDate: '2026-03-01', closingDate: '2026-05-01' }));

/** Run the daily job for `days` days; returns id → day numbers it was searched on. */
function simulate(shows, days, skipDays = []) {
  let stamps = {};
  const seen = {};
  for (let d = 0; d < days; d++) {
    if (skipDays.includes(d)) continue;
    const now = day(d);
    const r = pickShows(shows, stamps, now);
    assert.ok(r.shows.length <= MAX_SHOWS_PER_RUN);
    assert.equal(new Set(r.shows.map((s) => s.id)).size, r.shows.length);
    for (const s of r.shows) (seen[s.id] = seen[s.id] || []).push(d);
    stamps = mergeStamps(stamps, r.shows.map((s) => s.id), shows.map((s) => s.id), now.toISOString());
  }
  return seen;
}

test('with 220 current shows in a pool of 950, each is searched at least once a week, even when a run is dropped', () => {
  const current = Array.from({ length: 220 }, (_, i) => reg({ id: `cur-${i}` }));
  const seen = simulate([...old(730), ...current], 15, [6]);
  for (const s of current) {
    const days = [-1, ...(seen[s.id] || []), 15];
    for (let i = 1; i < days.length; i++) assert.ok(days[i] - days[i - 1] <= 7, `${s.id} waited ${days[i] - days[i - 1]} days`);
  }
});

test('the wider pool keeps its slots and is worked through without repeats', () => {
  const current = Array.from({ length: 160 }, (_, i) => reg({ id: `cur-${i}` }));
  const seen = simulate([...old(100), ...current], 10);
  assert.equal(Object.keys(seen).filter((id) => id.startsWith('old-')).length, 100);
  const r = pickShows([...old(100), ...current], {}, START);
  assert.ok(r.shows.length - r.current >= REST_SLOTS);
  // A run cut short halfway still reaches some of the wider pool.
  assert.ok(r.shows.slice(0, 30).some((s) => s.id.startsWith('old-')));
});

test('a show closed six weeks ago is still current; future, long-closed and national tour shows are not', () => {
  const today = '2026-12-31';
  assert.equal(isCurrent(reg({ status: 'closed', openingDate: '2026-10-28', closingDate: '2026-11-29' }), today), true); // Liberation, Berkeley Rep
  assert.equal(isCurrent(reg({ status: 'closed', openingDate: '2026-09-29', closingDate: '2026-11-15' }), today), true); // Sylvia UK tour
  assert.equal(isCurrent(reg({ status: 'closed', closingDate: '2026-08-01', openingDate: '2026-07-01' }), today), false);
  assert.equal(isCurrent(reg({ status: 'upcoming', openingDate: '2027-02-11' }), today), false);
  assert.equal(isCurrent(reg({ closingDate: null, openingDate: '2026-03-01' }), today), false);
  assert.equal(isCurrent(reg({ closingDate: null, openingDate: '2026-03-01', venue: 'Curve, Leicester (UK Tour)' }), today), true);
  assert.equal(isCurrent(reg({ market: 'tour' }), today), false);
});

test('a show that has not opened is never searched', () => {
  assert.deepEqual(pickShows([reg({ id: 'later', status: 'upcoming', openingDate: '2027-02-11' })], {}, START).shows, []);
});

test('stamps of shows that left the pool are dropped, others survive', () => {
  assert.deepEqual(mergeStamps({ a: '1', gone: '1' }, ['b'], ['a', 'b'], '2'), { a: '1', b: '2' });
});

test('an outlet is local to a city only when that city is most of what it reviews', () => {
  const shows = [1, 2, 3].map((i) => reg({ id: `sf-${i}`, city: 'san-francisco-ca' })).concat([1, 2, 3, 4].map((i) => reg({ id: `chi-${i}`, city: 'chicago-il' })));
  const reviews = [1, 2, 3].flatMap((i) => [{ showId: `sf-${i}`, outletId: 'sf-chronicle' }, { showId: `sf-${i}`, outletId: 'broadwayworld' }])
    .concat([1, 2, 3, 4].map((i) => ({ showId: `chi-${i}`, outletId: 'broadwayworld' })));
  const idx = localOutletIndex(shows, reviews);
  assert.deepEqual([...idx['san-francisco-ca']], ['sf-chronicle']);
  assert.deepEqual([...idx['chicago-il']], ['broadwayworld']);
});
