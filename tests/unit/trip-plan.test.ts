// Trip planner (BRO-10206): which To See shows play on each day of a trip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, NO_TIME } from '../../src/lib/whats-playing';
import {
  buildTrip, defaultCity, normalizeTrip, planFieldsFor, tripChoices, tripDays, MAX_TRIP_DAYS,
  type TripCityFile, type TripEntry, type TripShow,
} from '../../src/lib/trip-plan';

const TODAY = '2027-01-04'; // a Monday
const slots = (over: Record<number, { m?: string; e?: string }>) => Array.from({ length: 7 }, (_, i) => ({ m: over[i]?.m ?? null, e: over[i]?.e ?? null }));
const show = (id: string, extra: Partial<TripShow> = {}): TripShow => ({ id, slug: id, title: id, venue: 'V', category: 'broadway', status: 'open', openingDate: '2026-01-01', ...extra });
const entry = (show_id: string, extra: Partial<TripEntry> = {}): TripEntry => ({ show_id, planned_date: null, time_slot: null, curtain_time: null, ...extra });

const shows = [
  show('best', { score: 95 }),
  show('good', { score: 80 }),
  show('nosched', { score: 70 }),
  show('later', { status: 'upcoming', previewsStartDate: '2027-03-04' }),
  show('gone', { closingDate: '2027-01-03' }),
];
const week = '20270104';
const schedules: Record<string, unknown> = {
  best: { weeks: { [week]: slots({ 1: { e: '19:00' }, 2: { m: '14:00', e: '20:00' } }) } },
  good: { weeks: { [week]: slots({ 1: { e: '19:30' }, 2: { e: '19:30' } }) } },
  gone: { weeks: { [week]: slots({}) } },
};
const file: TripCityFile = { v: 1, generatedAt: '', city: 'new-york', shows, index: buildIndex(shows, (id: string) => schedules[id], '2027-01-03') };
const TRIP = { from: '2027-01-04', to: '2027-01-06' };
const ids = (rows: { show: TripShow }[]) => rows.map((r) => r.show.id);

test('each day lists the shows that play it, best reviewed first whatever the saved order', () => {
  const p = buildTrip(file, [entry('good'), entry('best')], TRIP, TODAY);
  assert.deepEqual(p.days.map((d) => [d.day, ids(d.rows)]), [
    ['2027-01-04', []],
    ['2027-01-05', ['best', 'good']],
    ['2027-01-06', ['best', 'good']],
  ]);
  assert.deepEqual([p.days[2].rows[0].m, p.days[2].rows[0].e], ['14:00', '20:00']);
  assert.equal(p.playingCount, 2);
});

test('a planned show appears on its day only, first, and stops being offered on the others', () => {
  const p = buildTrip(file, [entry('best'), entry('good', { planned_date: '2027-01-06', time_slot: 'evening', curtain_time: '19:30:00' })], TRIP, TODAY);
  assert.deepEqual(ids(p.days[1].rows), ['best']);
  assert.deepEqual(ids(p.days[2].rows), ['good', 'best']);
  assert.deepEqual(tripChoices(p.days[2].rows[0]), [{ slot: 'evening', time: '19:30', picked: true }]);
});

test('two plans on one day run in clock order', () => {
  const p = buildTrip(file, [
    entry('best', { planned_date: '2027-01-06', time_slot: 'evening', curtain_time: '20:00:00' }),
    entry('good', { planned_date: '2027-01-06', time_slot: 'matinee', curtain_time: null }),
  ], TRIP, TODAY);
  assert.deepEqual(ids(p.days[2].rows), ['good', 'best']);
});

test('shows with nothing on the dates are sorted into the honest reason', () => {
  const p = buildTrip(file, [entry('later'), entry('gone'), entry('nosched'), entry('best', { planned_date: '2027-02-01' }), entry('not-in-city')], TRIP, TODAY);
  assert.deepEqual(p.notPlaying.map((n) => [n.show.id, n.reason]), [
    ['later', { kind: 'opens', date: '2027-03-04' }],
    ['gone', { kind: 'closed', date: '2027-01-03' }],
  ]);
  assert.deepEqual(p.unposted.map((u) => [u.show.id, u.partial]), [['nosched', false]]);
  assert.deepEqual(p.elsewhere.map((x) => [x.show.id, x.date]), [['best', '2027-02-01']]);
  assert.equal(p.playingCount, 0);
});

test('a day past the posted listings is unknown for a running show, never "not playing"', () => {
  const far = buildTrip(file, [entry('best'), entry('later')], { from: '2027-04-01', to: '2027-04-02' }, TODAY);
  assert.deepEqual(far.notPlaying, []);
  assert.deepEqual(far.unposted.map((u) => u.show.id), ['best', 'later']);
  const edge = buildTrip(file, [entry('best')], { from: '2027-01-06', to: '2027-01-12' }, TODAY);
  assert.deepEqual(edge.unposted.map((u) => u.partial), [true]);
});

test('a visit already past is left out, and one planned for today is not', () => {
  const past = buildTrip(file, [entry('best', { planned_date: '2027-01-02' })], TRIP, TODAY);
  assert.equal(past.playingCount + past.elsewhere.length + past.notPlaying.length + past.unposted.length, 0);
  const now = buildTrip(file, [entry('best', { planned_date: TODAY })], TRIP, TODAY);
  assert.deepEqual(ids(now.days[0].rows), ['best']);
  assert.deepEqual(tripChoices(now.days[0].rows[0]), []);
});

test('the times offered keep the visitor\'s own time, once', () => {
  const row = (plan: TripEntry | null, m: string | null, e: string | null) => ({ show: shows[0], m, e, plan });
  assert.deepEqual(tripChoices(row(null, NO_TIME, '19:00')), [{ slot: 'matinee', time: null, picked: false }, { slot: 'evening', time: '19:00', picked: false }]);
  const custom = entry('best', { time_slot: 'custom', curtain_time: '17:00:00' });
  assert.deepEqual(tripChoices(row(custom, null, '19:00')).map((c) => [c.slot, c.time, c.picked]), [['evening', '19:00', false], ['custom', '17:00', true]]);
  const same = entry('best', { time_slot: 'custom', curtain_time: '19:00:00' });
  assert.deepEqual(tripChoices(row(same, null, '19:00')).map((c) => c.picked), [true]);
});

test('tapping a time saves it, tapping the picked one clears it, and an unknown clock stays unknown', () => {
  assert.deepEqual(planFieldsFor('2027-01-05', { slot: 'evening', time: '19:00', picked: false }), { planned_date: '2027-01-05', time_slot: 'evening', curtain_time: '19:00:00' });
  assert.deepEqual(planFieldsFor('2027-01-05', { slot: 'matinee', time: null, picked: false }), { planned_date: '2027-01-05', time_slot: 'matinee', curtain_time: null });
  assert.deepEqual(planFieldsFor('2027-01-05', { slot: 'evening', time: '19:00', picked: true }), { planned_date: null, time_slot: null, curtain_time: null });
});

test('trip dates are always from today on, in order and at most the maximum length', () => {
  const last = '2028-12-31';
  assert.deepEqual(normalizeTrip({}, TODAY, last), { from: TODAY, to: '2027-01-07' });
  assert.deepEqual(normalizeTrip({ from: '2020-01-01', to: '2027-01-05' }, TODAY, last), { from: TODAY, to: '2027-01-05' });
  assert.deepEqual(normalizeTrip({ from: 'junk', to: '2027-13' }, TODAY, last), { from: TODAY, to: '2027-01-07' });
  // Moving the first day past the last keeps the trip's length.
  assert.deepEqual(normalizeTrip({ from: '2027-02-01', to: '2027-01-07' }, TODAY, last, { from: TODAY, to: '2027-01-07' }), { from: '2027-02-01', to: '2027-02-04' });
  const long = normalizeTrip({ from: TODAY, to: '2027-06-01' }, TODAY, last);
  assert.equal(tripDays(long.from, long.to).length, MAX_TRIP_DAYS);
  assert.deepEqual(normalizeTrip({ from: '2029-05-01' }, TODAY, last), { from: last, to: last });
});

test('the first city is the one holding more of the list, New York on a tie', () => {
  const london = { ...file, city: 'london' as const, index: { ...file.index, ids: ['a', 'b'] } };
  const files = { 'new-york': file, london };
  assert.equal(defaultCity([entry('best')], files), 'new-york');
  assert.equal(defaultCity([entry('a'), entry('b'), entry('best')], files), 'london');
  assert.equal(defaultCity([], files), 'new-york');
});
