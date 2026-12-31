import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  SETTLE_HOURS, CLEAR_REPORT_HOURS, LEGACY_SEED, updateFirstSeen, isSettling, reportableCleared, ageHours,
} = require('./health-first-seen.js');

const T0 = '2026-11-04T12:00:00.000Z';
const T1 = '2026-11-05T12:00:00.000Z';
const T2 = '2026-11-06T12:00:00.000Z';
const T3 = '2026-11-07T12:00:00.000Z';
const w = (name) => ({ name, status: 'warn' });
const e = (name) => ({ name, status: 'error' });
const p = (name) => ({ name, status: 'pass' });

test('bootstrap (no firstSeen yet) seeds open rows as legacy so nothing is hidden', () => {
  const r = updateFirstSeen({ results: [] }, [w('A'), p('B')], T0);
  assert.equal(r.firstSeen.A, LEGACY_SEED);
  assert.equal(r.firstSeen.B, undefined);
  assert.equal(isSettling({ firstSeen: r.firstSeen.A }, 'warn', Date.parse(T0)), false);
});

test('a new warning gets today as first seen and keeps it on later runs', () => {
  let s = updateFirstSeen({ firstSeen: {} }, [w('A')], T0);
  assert.equal(s.firstSeen.A, T0);
  s = updateFirstSeen(s, [w('A')], T1);
  assert.equal(s.firstSeen.A, T0);
});

test('a warning is held for 48h, errors never are', () => {
  const now = Date.parse(T1);
  assert.equal(isSettling({ firstSeen: T0 }, 'warn', now), true);
  assert.equal(isSettling({ firstSeen: T0 }, 'error', now), false);
  assert.equal(isSettling({ firstSeen: T0 }, 'warn', Date.parse(T2)), false);
  assert.equal(SETTLE_HOURS, 48);
});

test('unknown or unparseable age is shown (fail-safe)', () => {
  const now = Date.parse(T1);
  assert.equal(isSettling({}, 'warn', now), false);
  assert.equal(isSettling({ firstSeen: 'garbage' }, 'warn', now), false);
  assert.equal(isSettling(null, 'warn', now), false);
  assert.equal(ageHours(undefined, now), null);
});

test('a row that clears is recorded; a short-lived warning is not reportable', () => {
  let s = updateFirstSeen({ firstSeen: {} }, [w('A'), w('B')], T0);
  s = updateFirstSeen(s, [w('B')], T1);
  assert.ok(s.cleared.A);
  assert.deepEqual(reportableCleared(s.cleared, Date.parse(T1)), []); // 24h warning was never shown
});

test('a warning that outlasted the hold is reportable when it clears; errors always are', () => {
  let s = updateFirstSeen({ firstSeen: {} }, [w('A'), e('E')], T0);
  s = updateFirstSeen(s, [w('A'), e('E')], T2);
  s = updateFirstSeen(s, [p('A'), p('E')], T3);
  const names = reportableCleared(s.cleared, Date.parse(T3)).map((x) => x.name).sort();
  assert.deepEqual(names, ['A', 'E']);
});

test('a row that flaps back within a week keeps its original clock', () => {
  let s = updateFirstSeen({ firstSeen: {} }, [w('A')], T0);
  s = updateFirstSeen(s, [], T2);       // cleared at T2
  s = updateFirstSeen(s, [w('A')], T3); // back 24h later
  assert.equal(s.firstSeen.A, T0);
  assert.equal(s.cleared.A, undefined);
});

test('a row that returns after the keep window starts a fresh clock', () => {
  let s = updateFirstSeen({ firstSeen: {} }, [w('A')], T0);
  s = updateFirstSeen(s, [], T1);
  const later = '2026-11-20T12:00:00.000Z';
  s = updateFirstSeen(s, [w('A')], later);
  assert.equal(s.firstSeen.A, later);
});

test('cleared entries expire after the keep window', () => {
  let s = updateFirstSeen({ firstSeen: {} }, [w('A')], T0);
  s = updateFirstSeen(s, [], T1);
  assert.ok(s.cleared.A);
  s = updateFirstSeen(s, [], '2026-11-20T12:00:00.000Z');
  assert.equal(s.cleared.A, undefined);
});

test('garbage input does not throw', () => {
  assert.doesNotThrow(() => updateFirstSeen(null, null, T0));
  assert.doesNotThrow(() => updateFirstSeen({ firstSeen: null, cleared: 5 }, [null, {}], T0));
});

test('cleared rows keep their error status through the stored openStatus map (as health-check.js saves it)', () => {
  const hist = { firstSeen: {}, openStatus: {} };
  let s = updateFirstSeen(hist, [e('E')], T0);
  hist.firstSeen = s.firstSeen; hist.openStatus = s.openStatus;
  s = updateFirstSeen(hist, [p('E')], T1);
  assert.equal(s.cleared.E.status, 'error');
  assert.deepEqual(reportableCleared(s.cleared, Date.parse(T1)).map((x) => x.name), ['E']); // a 24h-old error was shown
});

test('"Cleared since yesterday" drops a row after CLEAR_REPORT_HOURS', () => {
  const hist = { firstSeen: {}, openStatus: {} };
  let s = updateFirstSeen(hist, [e('E')], T0);
  hist.firstSeen = s.firstSeen; hist.openStatus = s.openStatus;
  s = updateFirstSeen(hist, [], T1);
  assert.equal(reportableCleared(s.cleared, Date.parse(T1) + (CLEAR_REPORT_HOURS - 1) * 3600e3).length, 1);
  assert.equal(reportableCleared(s.cleared, Date.parse(T1) + (CLEAR_REPORT_HOURS + 1) * 3600e3).length, 0);
});

// ── BRO-10359: a row is as old as its oldest case still open, not as old as its category ──
const ROW = 'Data: published scores outside the critic\'s rating';
const warn = (items) => [{ name: ROW, status: 'warn', items }];
const H = (h) => new Date(Date.parse('2026-12-31T00:00:00Z') + h * 3600000).toISOString();

test('a new case in a category that keeps coming back is new, and is held while the repairs have their turn', () => {
  // The real one: the category was listed Dec 27-30 for other reviews; the review found on Dec 31 was an hour old.
  let s = updateFirstSeen({ firstSeen: {} }, warn(['old']), H(-96));
  s = updateFirstSeen(s, [{ name: ROW, status: 'pass' }], H(-12));
  s = updateFirstSeen(s, warn(['new']), H(0));
  assert.equal(s.firstSeen[ROW], H(0));
  assert.equal(isSettling({ name: ROW, firstSeen: s.firstSeen[ROW] }, 'warn', Date.parse(H(1))), true);
});

test('a case the repairs fail on reaches the owner with its own date, whatever else joins or leaves the row', () => {
  let s = updateFirstSeen({ firstSeen: {} }, warn(['stuck', 'a']), H(0));
  s = updateFirstSeen(s, warn(['stuck', 'b']), H(24));
  s = updateFirstSeen(s, warn(['stuck', 'c']), H(49));
  assert.equal(s.firstSeen[ROW], H(0));
  assert.equal(isSettling({ name: ROW, firstSeen: s.firstSeen[ROW] }, 'warn', Date.parse(H(49))), false);
});

test('a case that flaps keeps its date; different cases every day never add up to one old problem', () => {
  let s = updateFirstSeen({ firstSeen: {} }, warn(['flap']), H(0));
  s = updateFirstSeen(s, warn(['x']), H(24));
  s = updateFirstSeen(s, warn(['flap']), H(48));
  assert.equal(s.firstSeen[ROW], H(0));
  s = updateFirstSeen(s, warn(['y']), H(72));
  assert.equal(s.firstSeen[ROW], H(72));
});

test('unknown age is shown: a row already listed when tracking starts keeps the category date, unless the check dates the case', () => {
  const before = { firstSeen: { [ROW]: H(-240) } };
  const s = updateFirstSeen(before, warn(['undated']), H(0));
  assert.equal(s.firstSeen[ROW], H(-240));
  assert.equal(updateFirstSeen(s, warn(['undated']), H(24)).firstSeen[ROW], H(-240), 'still shown on the next run');
  assert.equal(updateFirstSeen(s, warn(['next']), H(24)).firstSeen[ROW], H(24));
  assert.equal(updateFirstSeen(before, warn([{ key: '#1271', since: H(-1) }]), H(0)).firstSeen[ROW], H(-1));
  assert.equal(updateFirstSeen(before, warn([{ key: 'bad', since: H(5) }]), H(0)).firstSeen[ROW], H(-240), 'a future date is no date');
});

test('a row that names no cases, or names none, keeps the category clock', () => {
  for (const items of [undefined, []]) {
    assert.equal(updateFirstSeen({ firstSeen: { [ROW]: H(-240) } }, warn(items), H(0)).firstSeen[ROW], H(-240));
  }
});

test('day over day: a held category with only new cases reads as new, never as back or twice', () => {
  const { dayOverDay } = createRequire(import.meta.url)('./health-row-history.js');
  const at = Date.parse('2026-12-31T16:00:00Z');
  const row = (name, yesterday) => ({ name, ep: [['2026-10-01T00:00:00Z', '2026-10-05T00:00:00Z'], ['2026-12-31T10:00:00Z', '2026-12-31T15:00:00Z']], days: { '2026-12-30': yesterday, '2026-12-31': 'listed' } });
  const history = { a: row('Data: missing tickets', 'gone'), b: row('Data: missing posters', 'unmeasured') };
  assert.deepEqual(dayOverDay(history, at).back, ['Data: missing tickets']);
  const both = dayOverDay(history, at, { newCases: ['Data: missing tickets', 'Data: missing posters'] });
  assert.deepEqual([both.fresh, both.back, both.checkedAgain], [['Data: missing tickets'], [], ['Data: missing posters']]);
});
