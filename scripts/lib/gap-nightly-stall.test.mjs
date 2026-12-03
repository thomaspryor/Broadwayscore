// LIVE-DATA-LANE: replays the real bot-written data/audit/gap-recovery-nightly.jsonl (BRO-8627 acceptance: Nov stall window alerts, 11-30/12-01 do not)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { stallAlert, groupNights } = require('./gap-nightly-stall.js');
const N = require('./gap-recovery-nightly.js');

const row = (ts, status, recovered = 0) => ({ ts, status, recovered });
const at = (s) => Date.parse(s);

test('two zero nights -> alert', () => {
  const rows = [row('2026-11-24T06:30:00Z', 'ran', 5), row('2026-11-25T06:30:00Z', 'ran', 0), row('2026-11-26T06:30:00Z', 'ran', 0)];
  assert.equal(stallAlert(rows, at('2026-11-26T07:00:00Z')).key, 'nightly_stalled');
});
test('skipped (busy) and failed nights count', () => {
  const rows = [row('2026-11-25T06:30:00Z', 'busy'), row('2026-11-26T06:30:00Z', 'failed')];
  assert.ok(stallAlert(rows, at('2026-11-26T07:00:00Z')));
});
test('one zero night -> no alert', () => {
  const rows = [row('2026-11-25T06:30:00Z', 'ran', 9), row('2026-11-26T06:30:00Z', 'busy')];
  assert.equal(stallAlert(rows, at('2026-11-26T07:00:00Z')), null);
});
test('two rows the same UTC date are one night', () => {
  const rows = [row('2026-11-24T06:30:00Z', 'ran', 4), row('2026-11-25T03:22:00Z', 'busy'), row('2026-11-25T06:30:00Z', 'busy')];
  assert.equal(groupNights(rows).length, 2);
  assert.equal(stallAlert(rows, at('2026-11-25T07:00:00Z')), null);
});
test('a productive row anywhere in the night clears it', () => {
  const rows = [row('2026-11-25T06:30:00Z', 'busy'), row('2026-11-26T01:00:00Z', 'busy'), row('2026-11-26T06:30:00Z', 'ran', 3)];
  assert.equal(stallAlert(rows, at('2026-11-26T07:00:00Z')), null);
});
test('stale latest row -> alert; fresh -> none', () => {
  const rows = [row('2026-11-25T06:30:00Z', 'ran', 9), row('2026-11-26T06:30:00Z', 'ran', 9)];
  assert.ok(stallAlert(rows, at('2026-11-27T14:00:00Z')));
  assert.equal(stallAlert(rows, at('2026-11-27T10:00:00Z')), null);
});
test('dry_run and disabled rows are ignored; empty/never-run is quiet', () => {
  const rows = [row('2026-11-25T06:30:00Z', 'ran', 9), row('2026-11-26T06:30:00Z', 'dry_run'), row('2026-11-26T06:31:00Z', 'disabled')];
  assert.equal(stallAlert(rows, at('2026-11-26T07:00:00Z')), null);
  assert.equal(stallAlert([], Date.now()), null);
});
test('buildNightlyRow carries the stall alert on a busy night', () => {
  const prevRows = [row('2026-11-25T06:30:00Z', 'busy')];
  const r = N.buildNightlyRow({ runId: 'x', status: 'busy', counts: null, prevRows, ceiling: 60, nowMs: at('2026-11-26T06:30:00Z') });
  // BRO-8737: all-busy nights carry nightly_busy_streak (names the lock holder) instead of the generic stall.
  const stalled = (x) => x.alerts.some((a) => a.key === 'nightly_stalled' || a.key === 'nightly_busy_streak');
  assert.ok(stalled(r));
  const ok = N.buildNightlyRow({ runId: 'x', status: 'busy', counts: null, prevRows: [row('2026-11-25T06:30:00Z', 'ran', 5)], ceiling: 60, nowMs: at('2026-11-26T06:30:00Z') });
  assert.ok(!stalled(ok));
});
test('real ledger replay: Nov stall window alerts, 11-30 and 12-01 do not', () => {
  const f = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'audit', 'gap-recovery-nightly.jsonl');
  if (!fs.existsSync(f)) return;
  const rows = N.readNightlyRows(f);
  const alertOn = (day) => rows.map((r, i) => ({ r, i })).filter(({ r }) => r.ts.startsWith(day))
    .map(({ r, i }) => stallAlert(rows.slice(0, i + 1), Date.parse(r.ts)));
  for (const d of ['2026-11-26', '2026-11-27', '2026-11-28']) assert.ok(alertOn(d).every(Boolean) && alertOn(d).length, d);
  for (const d of ['2026-11-30', '2026-12-01']) assert.ok(alertOn(d).at(-1) === null, d);
});
test('busy-night stall alert is rendered in the digest line (BRO-8627 review)', () => {
  const prev = [row('2026-11-25T06:30:00Z', 'busy')];
  const now = at('2026-11-26T06:30:00Z');
  const r = N.buildNightlyRow({ runId: 'x', status: 'busy', counts: null, prevRows: prev, ceiling: 60, nowMs: now });
  assert.match(N.renderDigestLine([...prev, r], now + 3600e3), /Needs attention: .*skipped 2 scheduled nights in a row because another recovery run held the lock/);
});
test('unparseable latest ts does not mask staleness; failed with recovered>0 is not productive (documented)', () => {
  const rows = [row('2026-11-25T06:30:00Z', 'ran', 9), row('garbage', 'ran', 9)];
  assert.ok(stallAlert(rows, at('2026-11-30T00:00:00Z')));
  assert.ok(stallAlert([row('2026-11-25T06:30:00Z', 'failed', 4), row('2026-11-26T06:30:00Z', 'failed', 4)], at('2026-11-26T07:00:00Z')));
});
