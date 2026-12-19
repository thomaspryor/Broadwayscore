// BRO-9627: the low-disk card files once the hourly GC has left the Mac short
// twice in a row, at most daily, and the card is one the Mac lane accepts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decide, cardArgs, REFILE_MS } = require('./low-disk-card.js');
const { hasMacOnlyLine, macLaneVerdict } = require('./mac-only-marker.js');
const { evaluateVerifiability } = require('./verify-gate.js');

const NOW = Date.parse('2026-12-19T21:00:00Z');
const run = (state, free, nowMs = NOW) => decide({ state, free, floorGb: 30, nowMs });

test('one low reading does not file, the second in a row does, recovery resets', () => {
  const first = run(null, 24);
  assert.deepEqual(first, { file: false, state: { low: 1 } });
  assert.equal(run(first.state, 24).file, true);
  assert.deepEqual(run(first.state, 30), { file: false, state: { low: 0 } });
});

test('while low it refiles at most daily; a failed filing is retried next run', () => {
  const filed = { low: 2, filedAt: new Date(NOW).toISOString() };
  assert.equal(run(filed, 20, NOW + REFILE_MS - 1).file, false);
  assert.equal(run(filed, 20, NOW + REFILE_MS).file, true);
  assert.equal(run({ low: 2 }, 20).file, true, 'no filedAt was saved, so it tries again');
});

test('hovering around the floor does not refile inside a day', () => {
  let s = { low: 2, filedAt: new Date(NOW).toISOString() };
  for (const free of [31, 28, 28, 31, 28, 28]) {
    const d = run(s, free, NOW + 3600e3);
    assert.equal(d.file, false, `free ${free}`);
    s = d.state;
  }
});

test('an unmeasurable disk never files and keeps the count', () => {
  assert.deepEqual(run({ low: 1 }, NaN), { file: false, state: { low: 1 } });
});

test('the card carries what --mac-only --dispatch requires', () => {
  const a = cardArgs({ free: 24.2, floorGb: 30 });
  const val = (f) => a[a.indexOf(f) + 1];
  assert.ok(a.includes('--dispatch'));
  assert.equal(val('--condition-key'), 'mac-low-disk');
  const body = `MAC-ONLY: ${val('--mac-only')}\n\n${val('--notes')}`;
  assert.ok(hasMacOnlyLine(body));
  assert.equal(macLaneVerdict({ title: a[1], description: body }).verdict, 'mac-queue');
  assert.equal(evaluateVerifiability(body, []).cmd, 'node scripts/check-mac-disk-free.js --min-gb=30');
});
