// Unit tests for scripts/lib/grosses-history-repair.js (BRO-4985).
//
// Expected values are Playbill's own published figures
// (https://playbill.com/grosses?week=...), checked 2026-10-10.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  isSundayKey,
  weekKeyFor,
  nonSundayWeekKeys,
  deriveSeatsOffered,
  derivePreviewPerformances,
  repairGrossesHistory,
  findPreviewPerfWeeks,
  patchPreviewPerformances,
  previewRefill,
} = require('../../scripts/lib/grosses-history-repair.js');

test('weekKeyFor snaps a date to its week-ending Sunday', () => {
  assert.equal(weekKeyFor('2026-06-21'), '2026-06-21');
  assert.equal(weekKeyFor('2026-06-22'), '2026-06-21'); // Monday → Sunday before
  assert.equal(weekKeyFor('2026-07-06'), '2026-07-05');
  assert.equal(weekKeyFor('2026-06-24'), '2026-06-21'); // Wednesday
  assert.equal(weekKeyFor('2026-06-25'), '2026-06-28'); // Thursday → Sunday after
  assert.equal(weekKeyFor('2026-06-27'), '2026-06-28');
  assert.ok(isSundayKey('2026-10-04'));
  assert.ok(!isSundayKey('2026-10-05'));
  assert.ok(!isSundayKey('not-a-date'));
});

test('deriveSeatsOffered matches Playbill (Wicked 2026-08-09, 2023-07-16)', () => {
  assert.equal(deriveSeatsOffered({ attendance: 13428, capacity: 92.89, performances: 8 }), 14456);
  assert.equal(deriveSeatsOffered({ attendance: 13831, capacity: 95.68, performances: 8 }), 14456);
  // A flat 100% is rounded and capped by Playbill, so it fits dozens of seat
  // counts: no answer alone, the house size when known (Wicked 2025-07-13:
  // 1,926 seats x 8).
  assert.equal(deriveSeatsOffered({ attendance: 15408, capacity: 100, performances: 8 }), null);
  assert.equal(deriveSeatsOffered({ attendance: 15408, capacity: 100, performances: 8 }, { seatsPerPerfHint: 1926 }), 15408);
  // every-brilliant-thing 2026-03-15: 7,887 at 100 over 4. The old 0.05-point
  // check accepted 1,972 a performance; the house is 986.
  assert.equal(deriveSeatsOffered({ attendance: 7887, capacity: 100, performances: 4 }), null);
  assert.equal(deriveSeatsOffered({ attendance: 7887, capacity: 100, performances: 4 }, { seatsPerPerfHint: 1972 }), 7888);
  // A hint that is not one of the candidates is ignored.
  assert.equal(deriveSeatsOffered({ attendance: 7887, capacity: 100, performances: 4 }, { seatsPerPerfHint: 986 }), null);
  // Over 100% (Sweeney Todd 2023-07-16: 1,498 x 7 = 10,486 offered, 10,561 sold).
  assert.equal(deriveSeatsOffered({ attendance: 10561, capacity: 100.72, performances: 7 }), 10486);
  assert.equal(deriveSeatsOffered({ attendance: null, capacity: 90, performances: 8 }), null);
  assert.equal(deriveSeatsOffered({ attendance: 5000, capacity: 0, performances: 8 }), null);
});

test('derivePreviewPerformances needs two agreeing regular weeks', () => {
  // Swept Away 2024-11-17: 0 perfs + 8 previews, 1,018 seats.
  const week = { gross: 500000, attendance: 6515, capacity: 80.0, performances: 0 };
  const regular = { attendance: 7000, capacity: 85.95, performances: 8 }; // 8,144 offered
  assert.equal(derivePreviewPerformances(week, [regular, regular]), 8);
  // A neighbour the old backfill also undercounted (8 played, stored 4) disagrees.
  const undercounted = { attendance: 7000, capacity: 85.95, performances: 4 };
  assert.equal(derivePreviewPerformances(week, [undercounted, regular]), null);
  // One regular week alone is not enough.
  assert.equal(derivePreviewPerformances(week, [regular]), null);
});

test('repairGrossesHistory moves off-Sunday keys, fills seatsOffered and preview performances', () => {
  const regular = (att, cap) => ({ gross: 900000, capacity: cap, atp: 100, attendance: att, performances: 8 });
  const history = {
    _meta: {},
    weeks: {
      '2026-06-14': { wicked: regular(12969, 89.71) },
      '2026-06-22': { wicked: regular(13000, 89.93), chicago: regular(5000, 80) },
      '2026-06-21': { chicago: { ...regular(5100, 81), seatsOffered: 6296 } },
      '2026-06-28': { wicked: regular(13100, 90.62) },
      '2026-07-05': { wicked: { gross: 800000, capacity: 90.0, atp: 100, attendance: 13010, performances: 0 } },
    },
  };
  const stats = repairGrossesHistory(history);
  assert.deepEqual(stats.renamedKeys, [['2026-06-22', '2026-06-21']]);
  assert.deepEqual(nonSundayWeekKeys(history), []);
  assert.deepEqual(Object.keys(history.weeks), ['2026-06-14', '2026-06-21', '2026-06-28', '2026-07-05']);
  // The Sunday entry already there wins on a shared slug; the Monday-only slug moves over.
  assert.equal(history.weeks['2026-06-21'].chicago.attendance, 5100);
  assert.equal(history.weeks['2026-06-21'].wicked.attendance, 13000);
  assert.equal(history.weeks['2026-06-14'].wicked.seatsOffered, 14456);
  assert.equal(history.weeks['2026-07-05'].wicked.performances, 8);
  assert.equal(history.weeks['2026-07-05'].wicked.seatsOffered, 14456);
  // Idempotent.
  const again = repairGrossesHistory(history);
  assert.deepEqual(again, { renamedKeys: [], seatsOfferedFilled: 0, performancesFilled: 0, rowsMoved: 0, rowsUnplaced: 0 });
});

test('mergeGrossesHistory folds a remote Monday key back onto our Sunday', () => {
  const { mergeGrossesHistory } = require('../../scripts/lib/merge-grosses-history.js');
  const ours = { weeks: { '2026-06-21': { wicked: { gross: 1, attendance: 2 } } } };
  const remote = { weeks: {
    '2026-06-22': { wicked: { gross: 9, attendance: 9 }, chicago: { gross: 5 } },
    '2026-06-28': { wicked: { gross: 3 } },
  } };
  const { merged, stats } = mergeGrossesHistory(ours, remote);
  assert.deepEqual(Object.keys(merged.weeks), ['2026-06-21', '2026-06-28']);
  assert.equal(merged.weeks['2026-06-21'].wicked.gross, 1); // ours wins
  assert.equal(merged.weeks['2026-06-21'].chicago.gross, 5);
  assert.equal(stats.weeksRekeyed, 1);
});

test('repairGrossesHistory leaves an unprovable preview week alone', () => {
  const history = {
    weeks: {
      '2023-03-05': { sweeney: { gross: 1526254, capacity: 100, attendance: 10486, performances: 0 } },
      '2023-03-12': { sweeney: { gross: 1805510, capacity: 100, attendance: 10486, performances: 0 } },
    },
  };
  const stats = repairGrossesHistory(history);
  assert.equal(stats.performancesFilled, 0);
  assert.equal(history.weeks['2023-03-12'].sweeney.performances, 0);
  assert.equal(history.weeks['2023-03-12'].sweeney.seatsOffered, undefined);
});

// BRO-4987: the re-fetch that fills the preview weeks derivePreviewPerformances cannot prove.
test('findPreviewPerfWeeks lists Sunday weeks holding a gross with 0 performances', () => {
  const history = { weeks: {
    '2024-08-11': { 'a-2024': { gross: 100, performances: 0 }, 'b-2024': { gross: 50, performances: 8 } },
    '2024-08-18': { 'a-2024': { gross: 100, performances: 8 } },
    '2024-08-04': { 'c-2024': { gross: 0, performances: 0 } },
    '2024-08-05': { 'a-2024': { gross: 100, performances: 0 } }, // Monday key: not fetched
  } };
  assert.deepEqual(findPreviewPerfWeeks(history), ['2024-08-11']);
});

test('patchPreviewPerformances sets only performances (and a missing seatsOffered) when the gross agrees', () => {
  // Once Upon a Mattress 2024-08-11 is 0 + 8 on Playbill.
  const week = {
    'mattress-2024': { gross: 1234567, capacity: 90, atp: 100, attendance: 8000, performances: 0, seatsOffered: null },
    'wrong-gross-2024': { gross: 500, performances: 0 },
    'regular-2024': { gross: 900, performances: 8 },
  };
  const snapshot = {
    'mattress-2024': { gross: 1234567, capacity: 91, atp: 101, attendance: 8001, performances: 8, seatsOffered: 8800 },
    'wrong-gross-2024': { gross: 99999, performances: 8, seatsOffered: 1 },
    'regular-2024': { gross: 900, performances: 7 },
  };
  assert.deepEqual(patchPreviewPerformances(week, snapshot), ['mattress-2024']);
  assert.deepEqual(week['mattress-2024'], { gross: 1234567, capacity: 90, atp: 100, attendance: 8000, performances: 8, seatsOffered: 8800 });
  assert.equal(week['wrong-gross-2024'].performances, 0);
  assert.equal(week['regular-2024'].performances, 8);
});

test('patchPreviewPerformances keeps a stored seatsOffered and refuses an implausible count', () => {
  const week = { 'a-2024': { gross: 10, performances: 0, seatsOffered: 700 }, 'b-2024': { gross: 10, performances: 0 } };
  const snapshot = { 'a-2024': { gross: 10, performances: 7, seatsOffered: 999 }, 'b-2024': { gross: 10, performances: 40 } };
  assert.deepEqual(patchPreviewPerformances(week, snapshot), ['a-2024']);
  assert.equal(week['a-2024'].seatsOffered, 700);
  assert.equal(week['b-2024'].performances, 0);
});

test('the backfill script wires --refill-preview-perfs to the repair helpers', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../../scripts/backfill-grosses-history.ts', import.meta.url), 'utf8');
  assert.match(src, /--refill-preview-perfs/);
  assert.match(src, /--after/); // resume cursor: unsettled weeks must not block later ones
  assert.match(src, /positive integer/);
  assert.match(src, /findPreviewPerfWeeks\(history\)/);
  assert.match(src, /previewRefill\(history\.weeks, weeksToDo, dryRun\)/);
  assert.match(src, /batch\.apply\(weekDate, previewRows\)/);
  assert.ok(src.indexOf('batch.apply(') > src.indexOf('catch (error: any)', src.indexOf('await scrapeWeek(weekDate)')));
  assert.match(src, /Weeks fetched:/);
  assert.match(src, /unresolved: \$\{remaining\}/);
});

test('direct preview counts can exceed ten without loosening inference or replacing sales', () => {
  const regular = { performances: 8, seatsOffered: 8000 };
  for (const n of [1, 10, 11, 12, 15, 16]) {
    const initial = { performances: 0, gross: 500000, attendance: n * 839, capacity: 83.9 };
    const stored = { holiday: { ...initial } };
    const snapshot = { holiday: { ...initial, gross: 500001, performances: n, seatsOffered: n * 1000 } };
    if (n > 10) assert.equal(derivePreviewPerformances(initial, [regular, regular]), null);
    assert.deepEqual(patchPreviewPerformances(stored, snapshot), ['holiday']);
    assert.deepEqual(stored.holiday, { ...initial, performances: n, seatsOffered: n * 1000 });
    assert.deepEqual(patchPreviewPerformances(stored, snapshot), []);
  }
});

test('a busy week must agree with the published attendance, capacity and seats', () => {
  const row = { gross: 500000, attendance: 8800, capacity: 80, performances: 0 };
  const source = { ...row, performances: 11, seatsOffered: 11000 };
  for (const change of [
    { gross: 500002 }, { gross: NaN }, { attendance: 8799 }, { attendance: null },
    { capacity: NaN }, { capacity: 80.06 }, { seatsOffered: null }, { seatsOffered: 10999 },
    { seatsOffered: 22000 }, ...[0, -1, 1.5, '9', 17, Infinity].map(performances => ({ performances })),
  ]) {
    const week = { a: { ...row } };
    assert.deepEqual(patchPreviewPerformances(week, { a: { ...source, ...change } }), []);
    assert.deepEqual(week.a, row);
  }
  for (const change of [{ attendance: 0 }, { capacity: null }, { capacity: NaN },
    { gross: Infinity }, { seatsOffered: 22000 }, { capacity: 79.94 }]) {
    assert.deepEqual(patchPreviewPerformances({ a: { ...row, ...change } }, { a: source }), []);
  }
  // Both reports must agree with the seat total. Don't stack two 0.05-point margins.
  const drifted = { ...row, capacity: 79.92 };
  assert.deepEqual(patchPreviewPerformances({ a: drifted }, { a: { ...source, capacity: 79.96 } }), []);
  const stored = { a: { ...row, attendance: 15990, seatsOffered: 20000 } };
  const edge = { ...source, attendance: 15990, performances: 16, capacity: 79.95, seatsOffered: 20000 };
  assert.deepEqual(patchPreviewPerformances(stored, { a: edge }), ['a']);
  assert.equal(stored.a.seatsOffered, 20000);
});

test('preview refill handles partial and failed weeks, checkpoints, retries and isolated dry runs', () => {
  const gap = () => ({ gross: 1000, performances: 0 });
  const weeks = {
    first: { a: gap(), b: gap(), c: { gross: 0, performances: 0 } },
    failed: { d: gap() }, later: { e: gap() },
  };
  const before = structuredClone(weeks);
  const selected = ['first', 'failed'];
  const match = { gross: 1000, performances: 7 };
  const source = { a: match, b: { ...match, gross: 100 } };
  const preview = previewRefill(weeks, selected, true);
  assert.deepEqual(preview.apply('first', source), { patched: ['a'], missing: 1 });
  assert.deepEqual(preview.tally(), { patched: 1, remaining: 2 });
  assert.equal(preview.flush(() => assert.fail('dry run wrote data')), false);
  assert.deepEqual(weeks, before);

  let saves = 0;
  const save = () => { saves++; };
  const batch = previewRefill(weeks, selected, false);
  assert.throws(() => batch.apply('later', { e: match }));
  assert.deepEqual(batch.apply('first', source), { patched: ['a'], missing: 1 });
  assert.throws(() => batch.flush(() => { throw Error('disk full'); }), /disk full/);
  assert.equal(batch.flush(save), true);
  assert.deepEqual(batch.tally(), { patched: 1, remaining: 2 });
  // A conflicting repeat cannot replace an already accepted count or create a second write.
  assert.deepEqual(batch.apply('first', { a: { ...match, performances: 9 } }).patched, []);
  assert.equal(weeks.first.a.performances, 7);
  assert.deepEqual(batch.tally(), { patched: 1, remaining: 2 });
  assert.equal(batch.flush(save), false);
  batch.apply('failed', { d: match });
  assert.deepEqual(batch.tally(), { patched: 2, remaining: 1 });
  assert.equal(batch.flush(save), true);
  assert.equal(saves, 2);
  assert.deepEqual(weeks.later, before.later);
  assert.deepEqual(weeks.first.b, before.first.b);
});
