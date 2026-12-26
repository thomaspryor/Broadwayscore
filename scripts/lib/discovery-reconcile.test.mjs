import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  computeShowReconciliation,
  evaluateReconciliationSafety,
  resolveReconciliationFields,
  appendReconciliationAudit,
  RECONCILE_MAX_SHIFT_DAYS,
  isoDay,
  venueKey,
  unreadableCandidateDates,
  planBreakerRelease,
  releasedByBreakerLast24h,
} = require('./discovery-reconcile.js');

test('computeShowReconciliation: patches stale opening/preview/venue on an eligible show', () => {
  const existing = {
    title: 'Wanted',
    status: 'announced',
    openingDateSource: 'todaytix',
    openingDate: '2022-10-28',
    previewsStartDate: '2022-10-01',
    venue: 'Old Theatre',
  };
  const candidate = {
    title: 'Wanted',
    openingDate: '2026-10-15',
    openingDateSource: 'playbill',
    previewsStartDate: '2026-09-20',
    venue: 'New Theatre',
  };
  const patch = computeShowReconciliation(existing, candidate);
  assert.deepEqual(patch, {
    openingDate: '2026-10-15',
    openingDateSource: 'playbill',
    previewsStartDate: '2026-09-20',
    venue: 'New Theatre',
  });
});

test('computeShowReconciliation: no-op for an already-open show', () => {
  const existing = { title: 'Wanted', status: 'open', openingDateSource: 'todaytix' };
  const candidate = { title: 'Wanted', venue: 'New Theatre' };
  assert.equal(computeShowReconciliation(existing, candidate), null);
});

test('evaluateReconciliationSafety: 2+ agreeing sources are always trusted, even for venue changes', () => {
  const existing = { openingDate: '2026-01-01', previewsStartDate: '2025-12-01' };
  const result = evaluateReconciliationSafety(existing, { venue: 'New Theatre' }, 2);
  assert.equal(result.safe, true);
  assert.equal(result.reason, 'multi-source-agreement');
});

test('evaluateReconciliationSafety: single source, small date nudge is trusted (card #1446 drift-repair case)', () => {
  const existing = { openingDate: '2026-10-01', previewsStartDate: '2026-09-10' };
  const result = evaluateReconciliationSafety(
    existing,
    { openingDate: '2026-10-15', openingDateSource: 'playbill' },
    1
  );
  assert.equal(result.safe, true);
});

test('evaluateReconciliationSafety: single source venue change is held for corroboration', () => {
  const existing = { openingDate: null, previewsStartDate: null, venue: 'Old Theatre' };
  const result = evaluateReconciliationSafety(existing, { venue: 'New Theatre' }, 1);
  assert.equal(result.safe, false);
  assert.match(result.reason, /venue-change-single-source-unconfirmed/);
});

test('evaluateReconciliationSafety: single source venue FILL (no existing venue) is also held', () => {
  const existing = { openingDate: null, previewsStartDate: null, venue: null };
  const result = evaluateReconciliationSafety(existing, { venue: 'New Theatre' }, 1);
  assert.equal(result.safe, false);
  assert.match(result.reason, /venue-fill-single-source-unconfirmed/);
});

test('evaluateReconciliationSafety: single source date shift beyond the cap is held (wrong-production guard)', () => {
  const existing = { openingDate: '2026-01-01', previewsStartDate: null };
  const bigShiftDate = new Date('2026-01-01');
  bigShiftDate.setDate(bigShiftDate.getDate() + RECONCILE_MAX_SHIFT_DAYS + 30);
  const result = evaluateReconciliationSafety(
    existing,
    { openingDate: bigShiftDate.toISOString().split('T')[0], openingDateSource: 'todaytix' },
    1
  );
  assert.equal(result.safe, false);
  assert.match(result.reason, /shift-too-large/);
});

test('evaluateReconciliationSafety: single source date shift right at the cap boundary is trusted', () => {
  const existing = { openingDate: '2026-01-01', previewsStartDate: null };
  const capDate = new Date('2026-01-01');
  capDate.setDate(capDate.getDate() + RECONCILE_MAX_SHIFT_DAYS);
  const result = evaluateReconciliationSafety(
    existing,
    { openingDate: capDate.toISOString().split('T')[0], openingDateSource: 'todaytix' },
    1
  );
  assert.equal(result.safe, true);
});

test('evaluateReconciliationSafety: single source filling a date with NO existing baseline is held, not free-passed', () => {
  // Regression for a ship-check finding on the first version of this fix:
  // dayShift() returns 0 whenever either side is missing, so a naive
  // combined shift check let a single source fill in ANY date for a show
  // with no existing openingDate/previewsStartDate — the exact
  // parser-regression case the gate exists to catch, worse than a shift
  // because there's nothing to sanity-check the new value against.
  const existing = { openingDate: null, previewsStartDate: null };
  const result = evaluateReconciliationSafety(
    existing,
    { openingDate: '2099-01-01', openingDateSource: 'todaytix' },
    1
  );
  assert.equal(result.safe, false);
  assert.match(result.reason, /openingDate-fill-single-source-unconfirmed/);
});

test('evaluateReconciliationSafety: 2 sources CAN fill a date with no existing baseline', () => {
  const existing = { openingDate: null, previewsStartDate: null };
  const result = evaluateReconciliationSafety(
    existing,
    { openingDate: '2099-01-01', openingDateSource: 'todaytix' },
    2
  );
  assert.equal(result.safe, true);
});

test('resolveReconciliationFields: openingDate provenance always comes from a candidate that proposed the WINNING date', () => {
  // Regression for a ship-check finding: resolving openingDate and
  // openingDateSource as two independently-voted fields could pair a
  // majority-popular source LABEL with a date that label never actually
  // proposed. TodayTix proposes date A alone; two other sources agree on
  // date B with their own (different) source labels — B should win the
  // date vote AND carry a source label that actually proposed B.
  const existing = { openingDate: '2026-01-01', previewsStartDate: null, venue: null };
  const fields = {
    openingDate: new Map([
      ['2026-02-01', { sources: new Set(['todaytix']), openingDateSource: 'todaytix' }],
      ['2026-03-01', { sources: new Set(['playbill-broadway', 'showscore']), openingDateSource: 'playbill' }],
    ]),
  };
  const { patch } = resolveReconciliationFields(existing, fields);
  assert.equal(patch.openingDate, '2026-03-01');
  assert.equal(patch.openingDateSource, 'playbill');
});

test('resolveReconciliationFields: applies multi-source venue change, holds single-source venue change', () => {
  const existing = { openingDate: null, previewsStartDate: null, venue: 'Old Theatre' };
  const agreed = resolveReconciliationFields(existing, {
    venue: new Map([['New Theatre', new Set(['todaytix', 'olt'])]]),
  });
  assert.equal(agreed.patch.venue, 'New Theatre');
  assert.equal(agreed.heldFields.length, 0);

  const disputed = resolveReconciliationFields(existing, {
    venue: new Map([['New Theatre', new Set(['todaytix'])]]),
  });
  assert.equal(disputed.patch.venue, undefined);
  assert.equal(disputed.heldFields.length, 1);
  assert.equal(disputed.heldFields[0].field, 'venue');
});

test('evaluateReconciliationSafety: an unparseable candidate date is held, not treated as a zero-day shift', () => {
  const existing = { openingDate: '2026-01-01', previewsStartDate: null };
  const result = evaluateReconciliationSafety(
    existing,
    { openingDate: 'not-a-real-date', openingDateSource: 'todaytix' },
    1
  );
  assert.equal(result.safe, false);
  assert.match(result.reason, /shift-too-large/);
});

test('appendReconciliationAudit: writes a before/after trail and caps history at 50 runs', () => {
  const tmpPath = path.join(os.tmpdir(), `discovery-reconciliation-log-test-${process.pid}-${Date.now()}.json`);
  try {
    appendReconciliationAudit(
      [{ kind: 'applied', id: 'wanted-2026', title: 'Wanted', before: { venue: 'Old Theatre' }, after: { venue: 'New Theatre' } }],
      { mode: { dryRun: false } },
      tmpPath
    );
    let logged = JSON.parse(fs.readFileSync(tmpPath, 'utf8'));
    assert.equal(logged.runs.length, 1);
    assert.equal(logged.runs[0].entries[0].before.venue, 'Old Theatre');
    assert.equal(logged.runs[0].entries[0].after.venue, 'New Theatre');

    for (let i = 0; i < 60; i++) {
      appendReconciliationAudit([{ kind: 'applied', id: `show-${i}`, title: `Show ${i}` }], {}, tmpPath);
    }
    logged = JSON.parse(fs.readFileSync(tmpPath, 'utf8'));
    assert.equal(logged.runs.length, 50);
    // Oldest runs (including the first assertion's entry) are dropped, newest kept.
    assert.equal(logged.runs[logged.runs.length - 1].entries[0].id, 'show-59');
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
});

// BRO-9254: a hand-corrected title (official styling "HOLE!", feed lists "Hole!")
// must survive every discovery refresh. Reconciliation may refresh dates and venue,
// never the title, so a feed's casing can't revert the correction.
test('computeShowReconciliation: never patches title, even when the feed cases it differently', () => {
  const existing = {
    title: 'HOLE!',
    status: 'announced',
    openingDateSource: 'todaytix',
    openingDate: '2026-12-01',
    venue: 'Playwrights Horizons',
  };
  const candidate = {
    title: 'Hole!',
    openingDate: '2026-12-08',
    openingDateSource: 'playbill',
    venue: 'Playwrights Horizons',
  };
  const patch = computeShowReconciliation(existing, candidate);
  assert.ok(patch, 'date drift should still be reconciled');
  assert.equal('title' in patch, false);
  assert.equal(existing.title, 'HOLE!');
});

// BRO-9549: raw-string comparison made every Official London Theatre row look changed (the source sends
// "2027-02-21T18:43:21+00:00" for a stored "2027-02-21"), which tripped the breaker on every run for six weeks.
const upcoming = (o) => ({ title: 'Jimmy', status: 'upcoming', openingDateSource: null, ...o });

test('isoDay takes the written calendar day, with no UTC shift', () => {
  assert.strictEqual(isoDay('2027-02-21T18:43:21+00:00'), '2027-02-21');
  assert.strictEqual(isoDay('2027-02-21T00:30:00+01:00'), '2027-02-21');
  assert.strictEqual(isoDay('2027-02-21'), '2027-02-21');
  assert.strictEqual(isoDay('Feb 21, 2027'), '2027-02-21', 'a non-ISO date keeps its written day in any time zone');
  assert.strictEqual(isoDay('not a date'), null);
  assert.strictEqual(isoDay('2027-99-99'), null, 'an impossible ISO-looking date is unreadable');
  assert.strictEqual(isoDay('2027-02-30'), null);
  assert.strictEqual(isoDay(' 2027-02-21'), '2027-02-21');
  assert.strictEqual(isoDay('2027'), null, 'a year is not a day');
  assert.strictEqual(isoDay('2027-03'), null, 'a month is not a day');
  assert.strictEqual(isoDay('Sun, 21 Feb 2027 00:00:00 GMT'), '2027-02-21');
  assert.strictEqual(isoDay(null), null);
});

test('computeShowReconciliation: a timestamp for the same day is no change; a real date change still patches, as a day', () => {
  assert.strictEqual(computeShowReconciliation(upcoming({ previewsStartDate: '2027-01-14' }), { title: 'Jimmy', previewsStartDate: '2027-01-14T18:43:22+00:00' }), null);
  assert.deepStrictEqual(computeShowReconciliation(upcoming({ previewsStartDate: '2027-01-14' }), { title: 'Jimmy', previewsStartDate: '2027-01-16T18:43:22+00:00' }), { previewsStartDate: '2027-01-16' });
  assert.strictEqual(computeShowReconciliation(upcoming({ previewsStartDate: '2027-01-14' }), { title: 'Jimmy', previewsStartDate: 'TBC' }), null, 'an unreadable date proposes nothing');
  assert.deepStrictEqual(unreadableCandidateDates({ previewsStartDate: 'TBC', openingDate: '2027-02-01' }), ['previewsStartDate']);
});

test('venueKey: spellings of one house match; a different room or house does not', () => {
  assert.strictEqual(venueKey('The Old Vic'), venueKey('Old Vic'));
  assert.strictEqual(venueKey('The Arts at Marble Arch powered by TodayTix'), venueKey('The Arts at Marble Arch Powered by TodayTix'));
  assert.strictEqual(venueKey('Young Vic (Main House)'), venueKey('Young Vic'));
  assert.notStrictEqual(venueKey('Young Vic (Maria)'), venueKey('Young Vic'));
  assert.notStrictEqual(venueKey('Hampstead Theatre Downstairs'), venueKey('Hampstead Theatre'));
  assert.strictEqual(computeShowReconciliation(upcoming({ venue: 'The Old Vic' }), { title: 'Jimmy', venue: 'Old Vic' }), null);
  assert.deepStrictEqual(computeShowReconciliation(upcoming({ venue: 'Young Vic' }), { title: 'Jimmy', venue: 'Young Vic (Maria)' }), { venue: 'Young Vic (Maria)' });
});

const dec = (id, field, from, to) => ({ existing: { id, [field]: from }, patch: { [field]: to } });

test('planBreakerRelease: releases the smallest changes first within the rolling 24h budget', () => {
  const decisions = [
    dec('venue', 'venue', 'A', 'B'),
    dec('fill', 'previewsStartDate', null, '2027-03-01'),
    dec('big', 'previewsStartDate', '2027-03-01', '2027-04-20'),
    dec('nudge', 'previewsStartDate', '2027-03-01', '2027-03-02'),
  ];
  const p = planBreakerRelease(decisions, { cap: 2, releasedLast24h: 0 });
  assert.deepStrictEqual(p.release.map((d) => d.existing.id), ['nudge', 'big']);
  assert.deepStrictEqual(p.hold.map((d) => d.existing.id), ['fill', 'venue']);
  assert.strictEqual(planBreakerRelease(decisions, { cap: 2, releasedLast24h: 2 }).release.length, 0, 'budget spent today: hold all');
});

test('planBreakerRelease: a uniform date shift across the batch is a parser fault and is held whole', () => {
  const shifted = Array.from({ length: 10 }, (_, i) => dec(`s${i}`, 'previewsStartDate', `2027-03-${String(i + 1).padStart(2, '0')}`, `2027-03-${String(i + 2).padStart(2, '0')}`));
  const p = planBreakerRelease(shifted, { cap: 15 });
  assert.strictEqual(p.release.length, 0);
  assert.match(p.reason, /pattern \(10 of 10 dates moved 1 day/);
  const mixed = shifted.map((d, i) => (i % 2 ? dec(d.existing.id, 'previewsStartDate', '2027-03-01', '2027-03-05') : d));
  assert.strictEqual(planBreakerRelease(mixed, { cap: 15 }).release.length, 10, 'mixed moves are not a pattern');
  const plusMinus = shifted.map((d, i) => (i % 2 ? dec(d.existing.id, 'previewsStartDate', '2027-03-10', '2027-03-09') : d));
  assert.strictEqual(planBreakerRelease(plusMinus, { cap: 15 }).release.length, 0, 'a +1/-1 split is a time-zone fault, held whole');
});

test('planBreakerRelease: an unreadable existing date ranks as a fill and does not skew the pattern count', () => {
  const p = planBreakerRelease([dec('tbd', 'previewsStartDate', 'TBD', '2027-03-01'), dec('nudge', 'previewsStartDate', '2027-03-01', '2027-03-03')], { cap: 1 });
  assert.deepStrictEqual(p.release.map((d) => d.existing.id), ['nudge']);
  assert.deepStrictEqual(p.hold.map((d) => d.existing.id), ['tbd']);
  const fills = Array.from({ length: 9 }, (_, i) => dec(`f${i}`, 'previewsStartDate', 'TBD', '2027-03-01'));
  assert.ok(!/pattern/.test(planBreakerRelease(fills, { cap: 15 }).reason), 'unreadable baselines are not counted as one big shift');
});

test('planBreakerRelease: a multi-date patch ranks by its largest move; a batch within budget says so', () => {
  const both = { existing: { id: 'both', openingDate: '2027-03-10', previewsStartDate: '2027-03-01' }, patch: { openingDate: '2027-03-11', previewsStartDate: '2027-05-01' } };
  const p = planBreakerRelease([both, dec('nudge', 'previewsStartDate', '2027-03-01', '2027-03-03')], { cap: 1 });
  assert.deepStrictEqual(p.release.map((d) => d.existing.id), ['nudge']);
  const all = planBreakerRelease([dec('a', 'previewsStartDate', '2027-03-01', '2027-03-03')], { cap: 15 });
  assert.strictEqual(all.hold.length, 0);
  assert.match(all.reason, /^all 1 within the 24h budget/);
});

test('releasedByBreakerLast24h and appendReconciliationAudit recordEmpty: the budget counts every recent live applied patch; a clean run is logged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsc-recon-'));
  const p = path.join(dir, 'log.json');
  const now = Date.parse('2026-12-18T12:00:00Z');
  fs.writeFileSync(p, JSON.stringify({ runs: [
    { runAt: '2026-12-17T06:00:00Z', mode: { dryRun: false }, entries: [{ kind: 'applied', releasedByBreaker: true }] },
    { runAt: '2026-12-18T06:00:00Z', mode: { dryRun: false }, entries: [{ kind: 'applied', releasedByBreaker: true }, { kind: 'applied', releasedByBreaker: true }, { kind: 'applied' }] },
    { runAt: '2026-12-18T07:00:00Z', mode: { dryRun: true }, entries: [{ kind: 'applied', releasedByBreaker: true }] },
  ] }));
  assert.strictEqual(releasedByBreakerLast24h(p, now), 3, 'all 3 applied in the live run 6h ago; not the 30h-old run or the dry run');
  appendReconciliationAudit([], { mode: { dryRun: false }, breaker: { tripped: false }, recordEmpty: true }, p);
  const runs = JSON.parse(fs.readFileSync(p, 'utf8')).runs;
  assert.strictEqual(runs.length, 4);
  assert.deepStrictEqual(runs[3].breaker, { tripped: false });
  assert.strictEqual('recordEmpty' in runs[3], false);
  appendReconciliationAudit([], { mode: { dryRun: true } }, p);
  assert.strictEqual(JSON.parse(fs.readFileSync(p, 'utf8')).runs.length, 4, 'an empty dry run is still not logged');
  fs.rmSync(dir, { recursive: true, force: true });
});
