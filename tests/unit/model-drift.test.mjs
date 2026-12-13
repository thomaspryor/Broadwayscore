// LIVE-DATA-LANE: reads data/audit/commercial-data-history.json (bot ledger); data/shows.json (untracked core data); data/commercial.json (untracked core data); +3 more. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-5004: stored model values that a fresh run no longer reproduces are
// caught. require()s the real helpers and model (§15).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { liveModelRun, modelDrift, scanModelDrift, modelInputsKey } = require('../../scripts/lib/model-drift');
const healthCheck = require('../../scripts/health-check');
const { makeGrossesLookup } = require('../../scripts/lib/grosses-lookup');

// A running musical, two years of weekly grosses, closing date announced.
const WEEK = 7 * 86400000;
const first = new Date(Date.UTC(2024, 2, 3)); // a Sunday
const iso = (d) => d.toISOString().slice(0, 10);
const show = { slug: 'x', id: 'x', title: 'X', type: 'musical', previewsStartDate: '2024-02-27', openingDate: '2024-03-27', closingDate: null };
const weeks = {};
for (let i = 0; i < 100; i++) weeks[iso(new Date(first.getTime() + i * WEEK))] = { x: { gross: 1_300_000, performances: 8 } };
const lookup = makeGrossesLookup({ shows: { x: { allTime: { gross: 130_000_000, performances: 800, attendance: 800_000 } } } }, { weeks });

// What merge-model-recoupment.js stores after a run.
function storedAfterRun(comm, day) {
  const { tier, result } = liveModelRun(show, comm, lookup);
  return {
    ...comm,
    modelMethod: tier,
    modelRecoupmentPct: [result.recoupmentPctLow, result.recoupmentPctCentral, result.recoupmentPctHigh],
    modelBreakeven: result.weeklyBreakeven,
    modelCostBasis: comm.weeklyRunningCost,
    modelLastRun: day,
    modelInputsKey: liveModelRun(show, comm, lookup).inputsKey,
  };
}

describe('modelDrift', () => {
  const base = { capitalization: 25_000_000, weeklyRunningCost: 850_000 };

  test('a fresh run on the same inputs reproduces the stored values', () => {
    const stored = storedAfterRun(base, '2026-10-05');
    assert.equal(modelDrift(stored, liveModelRun(show, stored, lookup), '2026-10-05'), null);
    assert.equal(modelDrift(stored, liveModelRun(show, stored, lookup), '2026-10-09'), null);
  });

  test('the Gatsby case: a cost raised after the run is flagged, with the cost change', () => {
    const stored = storedAfterRun(base, '2026-10-05');
    // The recoupment range keeps the old cost until the next run.
    // (commercial-write-guard also moves modelCostBasis to the new cost, so in
    // real data the cost note may be absent; the range is flagged either way.)
    const edited = { ...stored, weeklyRunningCost: 1_000_000 };
    const d = modelDrift(edited, liveModelRun(show, edited, lookup), '2026-10-09');
    assert.equal(d.kind, 'drift');
    assert.ok(d.fresh < d.stored, `${d.fresh} < ${d.stored}`);
    assert.match(d.detail, /weekly cost 850000 -> 1000000/);
  });

  test('same day, same inputs: any gap beyond rounding means the run did not stick', () => {
    const stored = storedAfterRun(base, '2026-10-10');
    const lost = { ...stored, modelRecoupmentPct: stored.modelRecoupmentPct.map((v) => v + 8) };
    const d = modelDrift(lost, liveModelRun(show, lost, lookup), '2026-10-10');
    assert.equal(d.kind, 'same-day');
  });

  // BRO-9276 class guard: BRO-8247, 8991 and 9271 were all an input that moved
  // after today's run (a week of grosses, a cost edit, a comparables estimate)
  // flagged as "the run did not stick". An input fingerprint tells them apart,
  // so no tolerance has to be widened for the next case.
  test('same day, inputs moved after the run: never "same-day", judged as drift', () => {
    const stored = storedAfterRun(base, '2026-10-10');
    const small = { ...stored, weeklyRunningCost: 870_000 };
    assert.equal(modelDrift(small, liveModelRun(show, small, lookup), '2026-10-10'), null);
    const big = { ...stored, weeklyRunningCost: 1_000_000 };
    assert.equal(modelDrift(big, liveModelRun(show, big, lookup), '2026-10-10').kind, 'drift');
    // A new week of grosses after the run.
    const more = makeGrossesLookup({ shows: { x: { allTime: { gross: 131_300_000, performances: 808, attendance: 808_000 } } } }, { weeks });
    const fresh = liveModelRun(show, stored, more);
    assert.notEqual(fresh.inputsKey, stored.modelInputsKey);
    assert.notEqual(modelDrift(stored, fresh, '2026-10-10')?.kind, 'same-day');
  });

  test('post-run bookkeeping (designation resize, sources, lastUpdated) does not move the key', () => {
    const stored = storedAfterRun({ ...base, designation: 'Trickle', sources: [], lastUpdated: '2026-10-01' }, '2026-10-10');
    const touched = { ...stored, designation: 'Fizzle', sources: [{ url: 'u' }], lastUpdated: '2026-10-10', notes: 'n' };
    assert.equal(liveModelRun(show, touched, lookup).inputsKey, stored.modelInputsKey);
    const lost = { ...touched, modelRecoupmentPct: stored.modelRecoupmentPct.map((v) => v + 8) };
    assert.equal(modelDrift(lost, liveModelRun(show, lost, lookup), '2026-10-10').kind, 'same-day');
  });

  test('modelInputsKey ignores model* fields and is stable', () => {
    const stored = storedAfterRun(base, '2026-10-10');
    assert.equal(liveModelRun(show, stored, lookup).inputsKey, stored.modelInputsKey);
    assert.equal(modelInputsKey(show, { ...stored, modelRecoupmentPct: [1, 2, 3] }, null, null), modelInputsKey(show, stored, null, null));
  });

  test('same day: a sub-1% move on a high percentage is not flagged (BRO-9271)', () => {
    const stored = storedAfterRun(base, '2026-10-10');
    const fresh = liveModelRun(show, stored, lookup);
    const lo = { ...stored, modelRecoupmentPct: [0, 71.3, 0] };
    const hi = { ...stored, modelRecoupmentPct: [0, 1172.6, 0] };
    assert.equal(modelDrift(hi, { tier: fresh.tier, result: { recoupmentPctCentral: 1181.5 } }, '2026-10-10'), null);
    const mid = { ...stored, modelRecoupmentPct: [0, 150, 0] };
    assert.equal(modelDrift(mid, { tier: fresh.tier, result: { recoupmentPctCentral: 154 } }, '2026-10-10').kind, 'same-day');
    assert.equal(modelDrift(lo, { tier: fresh.tier, result: { recoupmentPctCentral: 72.2 } }, '2026-10-10'), null);
    assert.equal(modelDrift(hi, { tier: fresh.tier, result: { recoupmentPctCentral: 1240 } }, '2026-10-10').kind, 'same-day');
  });

  test('small moves between runs are not flagged', () => {
    const stored = storedAfterRun(base, '2026-10-05');
    const nudged = { ...stored, modelRecoupmentPct: stored.modelRecoupmentPct.map((v) => v + 2) };
    assert.equal(modelDrift(nudged, liveModelRun(show, nudged, lookup), '2026-10-09'), null);
  });

  test('a stored tier that no longer matches is flagged', () => {
    const stored = { ...storedAfterRun(base, '2026-10-05'), modelMethod: 'simplified-lifetime' };
    assert.equal(modelDrift(stored, liveModelRun(show, stored, lookup), '2026-10-09').kind, 'method');
  });

  test('records never modelled, or that a run would not model, are skipped', () => {
    assert.equal(modelDrift({ ...base }, liveModelRun(show, base, lookup), '2026-10-09'), null);
    assert.equal(liveModelRun(show, { weeklyRunningCost: 1 }, lookup).result, null);
  });

  test('a record that would now fall back to ai-estimated is flagged as a method change', () => {
    const stored = storedAfterRun(base, '2026-10-05');
    // Grosses gone (or zero): a run would store ai-estimated, as fela-2012
    // showed on the 2026-10-06 snapshot.
    for (const allTimeShows of [{}, { x: { allTime: { gross: 0, performances: 0, attendance: 0 } } }]) {
      const fresh = liveModelRun(show, stored, makeGrossesLookup({ shows: allTimeShows }, { weeks: {} }));
      assert.deepEqual({ tier: fresh.tier, result: fresh.result }, { tier: 'ai-estimated', result: null });
      assert.equal(modelDrift(stored, fresh, '2026-10-09').kind, 'method');
    }
    // A record stored as ai-estimated that stays ai-estimated is not flagged.
    const ai = { ...base, modelMethod: 'ai-estimated', modelLastRun: '2026-10-05' };
    assert.equal(modelDrift(ai, liveModelRun(show, ai, makeGrossesLookup({ shows: {} }, { weeks: {} })), '2026-10-09'), null);
  });
});

describe('scanModelDrift', () => {
  const base = { capitalization: 25_000_000, weeklyRunningCost: 850_000 };
  test('matches records to shows like merge-model-recoupment and counts by kind', () => {
    const ok = storedAfterRun(base, '2026-10-05');
    const edited = { ...storedAfterRun(base, '2026-10-05'), weeklyRunningCost: 1_000_000 };
    const out = scanModelDrift([show], { x: ok, 'x-2024': edited, orphan: ok, never: { ...base } }, lookup, '2026-10-09');
    assert.equal(out.checked, 2); // orphan has no show, never has no run
    assert.deepEqual(out.summary, { checked: 2, sameDay: 0, drift: 1, method: 0 });
    assert.equal(out.flagged[0].slug, 'x-2024');
  });
});

describe('health-check digest wiring', () => {
  test('the check is routed this-week, not dropped as low urgency', () => {
    const entry = healthCheck.getPlaybookEntry('Commercial model: stored vs fresh run');
    assert.ok(entry, 'playbook entry exists');
    assert.equal(entry.urgency, 'this-week');
  });
  test('the check runs and is part of the commercial group', () => {
    const rows = healthCheck.checkCommercialModelDrift();
    const row = rows.find((r) => r.name === 'Commercial model: stored vs fresh run');
    assert.ok(row);
    assert.ok(['pass', 'warn'].includes(row.status), `${row.status}: ${row.message}`);
    // With the data present the scan must actually run, not warn "Cannot check".
    const fs = require('node:fs');
    const have = ['shows', 'commercial', 'grosses', 'grosses-history']
      .every((f) => fs.existsSync(new URL(`../../data/${f}.json`, import.meta.url)));
    if (have) assert.ok(!/^Cannot check/.test(row.message), row.message);
  });
});
