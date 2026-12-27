import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { diffClosingDate, isNycCategory, planShowEvents, MAX_NEW_EVENTS } = require('./show-change-diff.js');

const feed = (extra = []) => [
  ...Array.from({ length: 1200 }, (_, i) => ({ id: `filler-${i}`, status: 'open' })),
  ...extra,
];
const show = (id, closingDate, o = {}) => ({ id, closingDate, status: 'open', ...o });

test('diffClosingDate: announced, extended, shortened, removed, unchanged', () => {
  assert.equal(diffClosingDate(null, '2027-01-04'), 'closing-announced');
  assert.equal(diffClosingDate(undefined, '2027-01-04'), 'closing-announced');
  assert.equal(diffClosingDate('2027-01-04', '2027-02-01'), 'closing-extended');
  assert.equal(diffClosingDate('2027-02-01', '2027-01-04'), 'closing-shortened');
  assert.equal(diffClosingDate('2027-01-04', null), null);
  assert.equal(diffClosingDate('2027-01-04', '2027-01-04'), null);
  assert.equal(diffClosingDate(null, null), null);
});

test('isNycCategory: Broadway and Off-Broadway only; no category means Broadway', () => {
  assert.equal(isNycCategory(undefined), true);
  assert.equal(isNycCategory('broadway'), true);
  assert.equal(isNycCategory('off-broadway'), true);
  assert.equal(isNycCategory('west-end'), false);
  assert.equal(isNycCategory('off-west-end'), false);
  assert.equal(isNycCategory('regional'), false);
});

test('planShowEvents: the first run records everything as seeded (no news from old dates)', () => {
  const r = planShowEvents({ shows: feed([show('ham-2015', '2027-01-04')]), existing: [] });
  assert.equal(r.seededRun, true);
  assert.deepEqual(r.events, [{ show_id: 'ham-2015', type: 'closing-announced', value: '2027-01-04', seeded: true }]);
});

test('planShowEvents: a later run announces a new date and records a move', () => {
  const existing = [{ show_id: 'old-2020', type: 'closing-announced', value: '2026-12-01' }];
  const r = planShowEvents({
    shows: feed([show('ham-2015', '2027-01-04'), show('old-2020', '2026-12-15')]),
    existing,
  });
  assert.deepEqual(r.events.map(e => [e.show_id, e.type, e.value, e.seeded]), [
    ['ham-2015', 'closing-announced', '2027-01-04', false],
    ['old-2020', 'closing-moved', '2026-12-15', false],
  ]);
});

test('planShowEvents: a date already recorded is never recorded twice', () => {
  const existing = [{ show_id: 'ham-2015', type: 'closing-announced', value: '2027-01-04' }];
  const r = planShowEvents({ shows: feed([show('ham-2015', '2027-01-04')]), existing });
  assert.equal(r.events.length, 0);
});

test('planShowEvents: skips London, closed shows and malformed dates', () => {
  const existing = [{ show_id: 'x', type: 'closing-announced', value: '2026-01-01' }];
  const r = planShowEvents({
    shows: feed([
      show('a-we', '2027-01-04', { category: 'west-end' }),
      show('b-closed', '2027-01-04', { status: 'closed' }),
      show('c-bad', 'Jan 4'),
      show('d-none', null),
      show('e-ob', '2027-01-04', { category: 'off-broadway' }),
    ]),
    existing,
  });
  assert.deepEqual(r.events.map(e => e.show_id), ['e-ob']);
});

test('planShowEvents: a flood of new dates is recorded silently and flagged', () => {
  const many = Array.from({ length: MAX_NEW_EVENTS + 1 }, (_, i) => show(`s-${i}`, '2027-01-04'));
  const r = planShowEvents({ shows: feed(many), existing: [{ show_id: 'x', type: 'closing-announced', value: '2026-01-01' }] });
  assert.equal(r.capped, true);
  assert.ok(r.events.every(e => e.seeded === true));
  const few = planShowEvents({ shows: feed(many.slice(0, MAX_NEW_EVENTS)), existing: [{ show_id: 'x', type: 'closing-announced', value: '2026-01-01' }] });
  assert.equal(few.capped, false);
  assert.ok(few.events.every(e => e.seeded === false));
});

test('planShowEvents: a truncated feed aborts instead of writing', () => {
  const r = planShowEvents({ shows: [show('ham-2015', '2027-01-04')], existing: [] });
  assert.match(r.abort, /minimum/);
  assert.deepEqual(r.events, []);
});

test('closingAlertChange: only a closing date within 60 days is news (owner 2026-12-11)', () => {
  const { closingAlertChange, isClosingAlertWorthy, CLOSING_ALERT_MAX_DAYS_OUT } = require('./show-change-diff.js');
  const now = new Date('2026-12-11T15:00:00Z');
  assert.equal(CLOSING_ALERT_MAX_DAYS_OUT, 60);
  // Announced: 3 weeks out alerts, 4 months out does not.
  assert.equal(closingAlertChange(null, '2027-01-01', now), 'closing-announced');
  assert.equal(closingAlertChange(null, '2027-04-11', now), null);
  // Edges: today and exactly 60 days alert; 61 days and the past do not.
  assert.equal(isClosingAlertWorthy('2026-12-11', now), true);
  assert.equal(isClosingAlertWorthy('2027-02-09', now), true);
  assert.equal(isClosingAlertWorthy('2027-02-10', now), false);
  assert.equal(isClosingAlertWorthy('2026-12-10', now), false);
  assert.equal(isClosingAlertWorthy(null, now), false);
  assert.equal(isClosingAlertWorthy('soon', now), false);
  // Moves: judged on the new date.
  assert.equal(closingAlertChange('2027-01-04', '2027-01-25', now), 'closing-extended');
  assert.equal(closingAlertChange('2027-01-04', '2027-06-28', now), null);
  assert.equal(closingAlertChange('2027-06-28', '2027-01-04', now), 'closing-shortened');
  // Unchanged or removed stays null.
  assert.equal(closingAlertChange('2027-01-04', '2027-01-04', now), null);
  assert.equal(closingAlertChange('2027-01-04', null, now), null);
});

test('isClosingAlertWorthy: New York day, impossible dates rejected', () => {
  const { isClosingAlertWorthy } = require('./show-change-diff.js');
  // 01:30 UTC Dec 12 is still Dec 11 in New York: a Dec 11 closing is today, not past.
  assert.equal(isClosingAlertWorthy('2026-12-11', new Date('2026-12-12T01:30:00Z')), true);
  assert.equal(isClosingAlertWorthy('2027-02-30', new Date('2026-12-11T15:00:00Z')), false);
});

test('detectChanges: a far closing date is deferred, then reported once within 60 days', () => {
  const { detectChanges } = require('../detect-show-changes.js');
  const { holdDeferredClosingDates } = require('./show-change-diff.js');
  const base = { status: 'open', openingDate: '2026-01-01', reviewCount: 10, score: 80 };
  const run = (prevState, currState, iso) => {
    const now = new Date(iso);
    const changes = detectChanges(currState, prevState, { now });
    return { changes: changes.s || [], baseline: holdDeferredClosingDates(currState, prevState, now) };
  };
  // Dec 11: closing announced for Jun 1 (172 days out): no alert, baseline keeps "no date".
  const r1 = run({ s: { ...base, closingDate: null } }, { s: { ...base, closingDate: '2027-06-01' } }, '2026-12-11T15:00:00Z');
  assert.equal(r1.changes.filter(c => c.type.startsWith('closing-')).length, 0);
  assert.equal(r1.baseline.s.closingDate, null);
  // Apr 2 (60 days out): the deferred announcement goes out, with its date.
  const r2 = run(r1.baseline, { s: { ...base, closingDate: '2027-06-01' } }, '2027-04-02T15:00:00Z');
  const closing = r2.changes.filter(c => c.type.startsWith('closing-'));
  assert.equal(closing.length, 1);
  assert.equal(closing[0].type, 'closing-announced');
  assert.equal(closing[0].closingDate, '2027-06-01');
  assert.equal(r2.baseline.s.closingDate, '2027-06-01');
  // A near date is reported at once and becomes the baseline.
  const r3 = run({ s: { ...base, closingDate: null } }, { s: { ...base, closingDate: '2027-01-04' } }, '2026-12-11T15:00:00Z');
  assert.equal(r3.changes[0].type, 'closing-announced');
  assert.equal(r3.baseline.s.closingDate, '2027-01-04');
  // A past or removed date is never held.
  assert.equal(holdDeferredClosingDates({ s: { closingDate: '2026-01-01' } }, { s: { closingDate: null } }, new Date('2026-12-11T15:00:00Z')).s.closingDate, '2026-01-01');
});

test('prunePendingClosingChanges: queued closing news must still be current and within 60 days', () => {
  const { prunePendingClosingChanges } = require('./show-change-diff.js');
  const now = new Date('2026-12-11T15:00:00Z');
  const pending = {
    near: [{ type: 'closing-announced', closingDate: '2027-01-04' }, { type: 'new-reviews' }],
    moved: [{ type: 'closing-announced', closingDate: '2027-01-04' }],
    far: [{ type: 'closing-announced', message: 'Closing date announced: April 11, 2027' }],
  };
  const state = { near: { closingDate: '2027-01-04' }, moved: { closingDate: '2027-01-18' }, far: { closingDate: '2027-04-11' } };
  const out = prunePendingClosingChanges(pending, state, now);
  assert.deepEqual(out.near.map(c => c.type), ['closing-announced', 'new-reviews']);
  assert.equal(out.moved, undefined, 'a queued change about an old date is dropped');
  assert.equal(out.far, undefined, 'a legacy queued change for a far date is dropped');
});
