// BRO-9398: the gross-multiple anchor. Buena Vista Social Club recouped its
// $17M on about $89.5M of grosses in 94 weeks while the cost-only simulation,
// on a $700K analyst running cost, read 42% (range 6-84%). Tests the real module.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { calculateRecoupment, GROSS_MULTIPLE, grossMultipleWeight, anchorToGrossMultiple, ALL_LIVE_OPTS } = require('../../scripts/lib/recoupment-model');

function weekly(start, weeks, gross) {
  const out = {};
  const t0 = Date.parse(start);
  for (let i = 0; i < weeks; i++) out[new Date(t0 + i * 7 * 86400000).toISOString().slice(0, 10)] = { gross, performances: 8 };
  return out;
}
// BVSC's shape: $17M musical, $700K analyst cost, ~$952K a week for 94 weeks.
const show = { slug: 'lean-musical', title: 'Lean Musical', type: 'musical', venue: 'Gerald Schoenfeld Theatre', previewsStartDate: '2025-02-21', openingDate: '2025-03-19', closingDate: '2027-01-17' };
const comm = { capitalization: 17_000_000, weeklyRunningCost: 700_000, costMethodology: 'reddit-standard' };
const grosses = weekly('2025-02-23', 94, 952_000);
const asOf = '2026-12-14';

describe('gross-multiple anchor (BRO-9398)', () => {
  it('is live for every category', () => {
    assert.equal(ALL_LIVE_OPTS.grossMultiple, true);
  });

  it('a lean long-running musical that grossed 5.3x its capitalization no longer reads under half recouped', () => {
    const sim = calculateRecoupment(show, comm, null, grosses, { asOf, grossMultiple: false, ignoreReportedOutcome: true });
    const live = calculateRecoupment(show, comm, null, grosses, { asOf, ignoreReportedOutcome: true });
    assert.ok(sim.recoupmentPctCentral < 50, `fixture must reproduce the miss: ${sim.recoupmentPctCentral}`);
    assert.ok(live.recoupmentPctCentral >= 60, `central ${live.recoupmentPctCentral}`);
    assert.ok(live.recoupmentPctLow <= 100 && live.recoupmentPctHigh >= 100, `range ${live.recoupmentPctLow}-${live.recoupmentPctHigh} should hold 100`);
    assert.ok(live.warnings.some((w) => /gross multiple/.test(w)));
  });

  it('keeps a show grossing under its weekly cost low (40% stays on the simulation)', () => {
    const losing = calculateRecoupment(show, { ...comm, weeklyRunningCost: 1_200_000 }, null, weekly('2025-02-23', 60, 900_000), { asOf: '2026-04-20', ignoreReportedOutcome: true });
    assert.ok(losing.recoupmentPctCentral < 40, `central ${losing.recoupmentPctCentral}`);
  });

  it('ramps in from week 4 to week 12', () => {
    assert.equal(grossMultipleWeight(3), 0);
    assert.equal(grossMultipleWeight(4), 0);
    assert.equal(grossMultipleWeight(8), GROSS_MULTIPLE.weight / 2);
    assert.equal(grossMultipleWeight(12), GROSS_MULTIPLE.weight);
    assert.equal(grossMultipleWeight(200), GROSS_MULTIPLE.weight);
  });

  it('blends each scenario and orders the range', () => {
    const results = { optimistic: { recoupmentPct: 80 }, central: { recoupmentPct: 40 }, pessimistic: { recoupmentPct: 0 } };
    const schedule = Array.from({ length: 52 }, () => ({ gross: 1_000_000 }));
    const a = anchorToGrossMultiple(results, schedule, 13_000_000, 'musical');
    // 52 weeks at $1M on $13M = 4.0x; a musical needs exp(-0.514) * 52^0.526 = 4.8x, so about 84%.
    assert.ok(Math.abs(a.multiple - 4) < 1e-9);
    assert.ok(a.pct > 80 && a.pct < 88, `pct ${a.pct}`);
    assert.ok(results.pessimistic.recoupmentPct < results.central.recoupmentPct && results.central.recoupmentPct < results.optimistic.recoupmentPct);
    assert.equal(results.central.simulatedPct, 40);
    assert.equal(results.central.recouped, results.central.recoupmentPct >= 100);
  });

  it('takes an excluded tax credit off after the band, so the range never inverts', () => {
    const results = { optimistic: { recoupmentPct: 0 }, central: { recoupmentPct: 0 }, pessimistic: { recoupmentPct: 0 } };
    const schedule = Array.from({ length: 20 }, () => ({ gross: 100_000 }));
    const a = anchorToGrossMultiple(results, schedule, 17_000_000, 'musical', { excludedCreditPct: 17.6 });
    assert.ok(a.pct < 0, `fixture needs the credit to exceed the multiple: ${a.pct}`);
    assert.ok(results.pessimistic.recoupmentPct <= results.central.recoupmentPct && results.central.recoupmentPct <= results.optimistic.recoupmentPct);
  });

  it('does nothing without capitalization or before week 5', () => {
    const r = { central: { recoupmentPct: 10 } };
    assert.equal(anchorToGrossMultiple(r, [{ gross: 1 }], 1e6, 'play'), null);
    assert.equal(anchorToGrossMultiple(r, Array(20).fill({ gross: 1 }), 0, 'play'), null);
    assert.equal(r.central.recoupmentPct, 10);
  });

  it('counts played weeks only, not weeks to an announced closing date', () => {
    // A live run (no asOf) schedules weeks to the closing date; the multiple must
    // not grow with them. Dates are relative to today so the fixture never ages.
    const DAY = 86400000;
    const iso = (t) => new Date(t).toISOString().slice(0, 10);
    const start = Date.now() - 94 * 7 * DAY;
    const far = { ...show, previewsStartDate: iso(start - 2 * DAY), openingDate: iso(start + 26 * DAY), closingDate: iso(Date.now() + 365 * DAY) };
    const recent = weekly(iso(start), 94, 952_000);
    const now = calculateRecoupment(far, comm, null, recent, { playedWeeksOnly: true, ignoreReportedOutcome: true });
    const later = calculateRecoupment(far, comm, null, recent, { ignoreReportedOutcome: true });
    assert.ok(later.totalRunWeeks > now.totalRunWeeks + 10, 'fixture must project unplayed weeks');
    const multipleOf = (r) => Number(r.warnings.find((w) => /gross multiple/.test(w)).match(/grossed ([\d.]+)x/)[1]);
    assert.equal(multipleOf(later), multipleOf(now));
  });

  it('leaves out an earlier production sharing the grosses key', () => {
    const withOld = { ...weekly('2015-01-04', 50, 1_500_000), ...grosses };
    // 50 weeks at $1.5M from 2015 would add 4.4x; only this production's 5.3x counts.
    const r = calculateRecoupment(show, comm, null, withOld, { asOf, ignoreReportedOutcome: true });
    assert.match(r.warnings.find((w) => /gross multiple/.test(w)), /grossed 5\.\dx/);
  });

  it('never blends a show marked closed, and keeps cumulativeProfit on the blended %', () => {
    const closed = calculateRecoupment({ ...show, status: 'closed', closingDate: null }, comm, null, grosses, { ignoreReportedOutcome: true });
    assert.ok(!closed.warnings.some((w) => /gross multiple/.test(w)));
    const live = calculateRecoupment(show, comm, null, grosses, { asOf, ignoreReportedOutcome: true });
    assert.ok(Math.abs(live.central.cumulativeProfit / live.effectiveCapitalization * 100 - live.recoupmentPctCentral) < 0.1);
    assert.ok(Number.isFinite(live.central.simulatedProfit));
    if (!live.central.recouped) assert.equal(live.central.recoupWeek, null);
  });
});

