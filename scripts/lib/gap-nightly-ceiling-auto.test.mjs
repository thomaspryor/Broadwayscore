// BRO-8735: a repeatedly binding gap-recovery nightly ceiling raises itself.
// Replays the real nightly rows from Nov 18 - Dec 3 2026, when the ceiling sat at 60
// and bound on 11-22, 11-23, 11-30, 12-01, 12-03 with only a passive digest line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const N = require('./gap-recovery-nightly.js');

const r = (ts, runId, status, accepted, ceilingHit, ceiling = 60) => ({ ts, runId, status, accepted, ceilingHit, ceiling });
// Copied from data/audit/gap-recovery-nightly.jsonl (fields the decision reads).
const REAL = [
  r('2026-11-18T08:00:00.000Z', 'nightly-2026-11-18T0730-1', 'ran', 11, false),
  r('2026-11-19T08:00:00.000Z', 'nightly-2026-11-19T0730-1', 'ran', 50, false),
  r('2026-11-21T08:03:00.000Z', 'nightly-2026-11-21T0730-1', 'ran', 13, false),
  r('2026-11-22T07:12:00.000Z', 'nightly-2026-11-22T0630-1', 'ran', 60, true),
  r('2026-11-23T07:11:00.000Z', 'nightly-2026-11-23T0632-27954', 'ran', 60, true),
  r('2026-11-24T06:31:00.000Z', 'nightly-2026-11-24T0630-55776', 'failed', 5, false),
  r('2026-11-25T06:30:00.000Z', 'nightly-2026-11-25T0630-11880', 'busy', 0, false),
  r('2026-11-28T06:30:10.604Z', 'nightly-2026-11-28T0630-80452', 'busy', 0, false),
  r('2026-11-30T06:53:05.183Z', 'nightly-2026-11-30T0630-50956', 'ran', 60, true),
  r('2026-12-01T07:23:36.626Z', 'nightly-2026-12-01T0630-65108', 'ran', 60, true),
  r('2026-12-02T07:28:31.345Z', 'nightly-2026-12-02T0630-96309', 'ran', 29, false),
  r('2026-12-03T06:57:26.635Z', 'nightly-2026-12-03T0630-92923', 'ran', 60, true),
];
const upTo = (day) => REAL.filter((x) => x.ts.slice(0, 10) <= day);
const decide = (day, extra = {}) => N.decideCeilingAuto({ base: 60, prevRows: upTo(day), max: 1000, timeBudgetMin: 90, ...extra });

test('replay: raises the night after 11-23 and the night after 12-01', () => {
  const a = decide('2026-11-23');
  assert.equal(a.effective, 90);
  assert.deepEqual({ from: a.ceilingAuto.from, to: a.ceilingAuto.to }, { from: 60, to: 90 });
  assert.match(a.ceilingAuto.why, /2 of the last 3 run nights/);
  const b = decide('2026-12-01');
  assert.equal(b.effective, 90);
  assert.ok(b.ceilingAuto);
});

test('replay: no raise after a single hit or before any hit', () => {
  assert.equal(decide('2026-11-21').ceilingAuto, null);
  assert.equal(decide('2026-11-22').ceilingAuto, null); // 1 of 3
  assert.equal(decide('2026-11-22').effective, 60);
});

test('busy nights are not run nights; a failed night is', () => {
  // last 3 run nights after 11-28: 11-22 hit, 11-23 hit, 11-24 failed -> 2 of 3
  assert.ok(decide('2026-11-28').ceilingAuto);
});

test('sticky: carried state keeps the raised ceiling, and old lower-level hits do not re-raise', () => {
  const night1 = decide('2026-11-23');
  // the next run (11-24, failed, ceiling 90, no hit) -> state carries 90, the 60-level hits no longer count
  const rows = [...upTo('2026-11-23'), r('2026-11-24T06:31:00.000Z', 'nightly-2026-11-24T0630-1', 'failed', 5, false, 90)];
  const night2 = N.decideCeilingAuto({ base: 60, state: night1.state, prevRows: rows, max: 1000, timeBudgetMin: 90 });
  assert.equal(night2.effective, 90);
  assert.equal(night2.ceilingAuto, null);
  // two hits at 90 -> 135
  rows.push(r('2026-11-25T07:00:00.000Z', 'nightly-2026-11-25T0630-1', 'ran', 90, true, 90), r('2026-11-26T07:00:00.000Z', 'nightly-2026-11-26T0630-1', 'ran', 90, true, 90));
  const night3 = N.decideCeilingAuto({ base: 60, state: night2.state, prevRows: rows, max: 1000, timeBudgetMin: 90 });
  assert.equal(night3.effective, 135);
});

test('a changed configured base resets the carried state (owner setting respected)', () => {
  const d = N.decideCeilingAuto({ base: 200, state: { base: 60, effective: 135 }, prevRows: [], max: 1000 });
  assert.equal(d.effective, 200);
  const lower = N.decideCeilingAuto({ base: 40, state: { base: 60, effective: 135 }, prevRows: [], max: 1000 });
  assert.equal(lower.effective, 40);
});

test('capped by the hard max, then binding at the max is flagged atMax and alerts as ACTION', () => {
  const hitsAt = (c) => [r('2026-12-01T07:00:00Z', 'x', 'ran', c, true, c), r('2026-12-02T07:00:00Z', 'x', 'ran', c, true, c)];
  const d = N.decideCeilingAuto({ base: 800, prevRows: hitsAt(800), max: 1000 });
  assert.equal(d.effective, 1000);
  assert.match(d.ceilingAuto.why, /hard max/);
  const m = N.decideCeilingAuto({ base: 800, state: d.state, prevRows: hitsAt(1000), max: 1000 });
  assert.equal(m.effective, 1000);
  assert.equal(m.ceilingAuto, null);
  assert.equal(m.atMax, true);
  const keys = N.decideAlerts({ ceilingHit: true, ceiling: 1000, ceilingAtMax: true }).map((a) => a.key);
  assert.deepEqual(keys, ['ceiling_at_max']);
});

test('never above what TIME_BUDGET_MIN allows', () => {
  // 60 accepted in 30 min = 2/min; x2 headroom x 20 min budget = 80
  const rows = [r('2026-12-01T07:00:00Z', 'nightly-2026-12-01T0630-1', 'ran', 60, true), r('2026-12-02T07:00:00Z', 'nightly-2026-12-02T0630-1', 'ran', 60, true)];
  const d = N.decideCeilingAuto({ base: 60, prevRows: rows, max: 1000, timeBudgetMin: 20 });
  assert.equal(d.effective, 80);
  assert.match(d.ceilingAuto.why, /time budget/);
  // on the real ledger the time cap does not bind a 60 -> 90 raise (12-03: 60 in ~27 min)
  assert.ok(N.ceilingTimeCap(REAL, 90) >= 90);
});

test('the nightly row records ceilingAuto and drops the passive ceiling_hit line for a raised night', () => {
  const ceilingAuto = { from: 60, to: 90, why: 'ceiling hit on 2 of the last 3 run nights' };
  const row = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: { accepted: 90, ceilingHit: true }, counts: null, prevRows: [], ceiling: 90, ceilingAuto });
  assert.deepEqual(row.ceilingAuto, ceilingAuto);
  assert.ok(!row.alerts.some((a) => a.key === 'ceiling_hit' || a.key === 'ceiling_at_max'));
  const stuck = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: { accepted: 1000, ceilingHit: true }, counts: null, prevRows: [], ceiling: 1000, ceilingAtMax: true });
  assert.ok(stuck.alerts.some((a) => a.key === 'ceiling_at_max'));
});

test('GAP_RECOVERY_NIGHTLY_CEILING_MAX env', () => {
  assert.equal(N.nightlyCeilingMax({}), 1000);
  assert.equal(N.nightlyCeilingMax({ GAP_RECOVERY_NIGHTLY_CEILING_MAX: '400' }), 400);
  assert.equal(N.nightlyCeilingMax({ GAP_RECOVERY_NIGHTLY_CEILING_MAX: 'x' }), 1000);
});

test('replay on the committed ledger file itself (when present)', (t) => {
  const rows = N.readNightlyRows(new URL('../../data/audit/gap-recovery-nightly.jsonl', import.meta.url).pathname);
  if (!rows.some((x) => x.ts.startsWith('2026-12-01'))) return t.skip('ledger rows for Nov-Dec 2026 not in this checkout');
  const at = (day) => N.decideCeilingAuto({ base: 60, prevRows: rows.filter((x) => x.ts.slice(0, 10) <= day), max: 1000, timeBudgetMin: 90 });
  assert.deepEqual([at('2026-11-23').effective, at('2026-12-01').effective], [90, 90]);
  assert.equal(at('2026-11-22').ceilingAuto, null);
});

// Ship-check findings (Codex + Claude reviewer), each pinned.
test('lowering the base is respected: hits recorded at the old higher level do not re-raise it', () => {
  const d = N.decideCeilingAuto({ base: 40, state: { base: 60, effective: 90 }, prevRows: upTo('2026-12-03'), max: 1000, timeBudgetMin: 90 });
  assert.equal(d.effective, 40);
  assert.equal(d.ceilingAuto, null);
});

test('an explicit 0 ceiling is kept, never auto-raised', () => {
  const d = N.decideCeilingAuto({ base: 0, prevRows: upTo('2026-12-03'), max: 1000 });
  assert.equal(d.effective, 0);
  assert.equal(d.ceilingAuto, null);
});

test('two runs on the same date are one night', () => {
  const rows = [r('2026-12-02T07:00:00Z', 'nightly-2026-12-02T0630-1', 'ran', 60, true), r('2026-12-02T15:00:00Z', 'nightly-2026-12-02T1430-1', 'ran', 60, true)];
  assert.equal(N.decideCeilingAuto({ base: 60, prevRows: rows, max: 1000 }).ceilingAuto, null);
});

test('a carried raise is clamped by a lowered time budget (never below base)', () => {
  const rows = [r('2026-12-01T07:00:00Z', 'nightly-2026-12-01T0630-1', 'ran', 60, false)];
  const d = N.decideCeilingAuto({ base: 60, state: { base: 60, effective: 500 }, prevRows: rows, max: 1000, timeBudgetMin: 20 });
  assert.equal(d.effective, 80); // 2/min x2 x20
  const floor = N.decideCeilingAuto({ base: 60, state: { base: 60, effective: 500 }, prevRows: rows, max: 1000, timeBudgetMin: 5 });
  assert.equal(floor.effective, 60);
});

test('ceiling_at_max only alerts on a night that actually hit the ceiling, and names the limit', () => {
  const quiet = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: { accepted: 10, ceilingHit: false }, counts: null, prevRows: [], ceiling: 1000, ceilingAtMax: 'hard max 1000' });
  assert.ok(!quiet.alerts.some((a) => a.key === 'ceiling_at_max'));
  const busy = N.buildNightlyRow({ runId: 'b', status: 'busy', summary: null, counts: null, prevRows: [], ceiling: 1000, ceilingAtMax: 'hard max 1000' });
  assert.ok(!busy.alerts.some((a) => a.key === 'ceiling_at_max'));
  const hit = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: { accepted: 1000, ceilingHit: true }, counts: null, prevRows: [], ceiling: 1000, ceilingAtMax: 'hard max 1000' });
  const a = hit.alerts.find((x) => x.key === 'ceiling_at_max');
  assert.match(a.text, /hard max 1000/);
});

test('the morning digest says when the limit rose on its own', () => {
  const ceilingAuto = { from: 60, to: 90, why: 'x' };
  const row = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: { accepted: 50 }, counts: null, prevRows: [], ceiling: 90, ceilingAuto });
  assert.match(N.renderDigestLine([row], Date.parse(row.ts)), /rose on its own from 60 to 90/);
});
