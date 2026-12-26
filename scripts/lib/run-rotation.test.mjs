import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { rotateDaily } = require('./run-rotation.js');

const days = (from, k) => Array.from({ length: k }, (_, i) => new Date(Date.parse(from) + i * 86400000).toISOString().slice(0, 10));

test('a capped daily run reaches every item within ceil(n/step) days (BRO-8698)', () => {
  // enrich-stubhub-prices.js: 43 shows, the 4-min budget finishes as few as 4.
  const items = Array.from({ length: 43 }, (_, i) => `show-${i}`);
  const step = 4;
  const reached = new Set();
  for (const d of days('2026-12-03', Math.ceil(items.length / step))) {
    rotateDaily(items, d, step).ordered.slice(0, step).forEach(x => reached.add(x));
  }
  assert.equal(reached.size, items.length, 'some item never reaches the front');
  // The old behaviour (same start every day) reaches only the first `step`.
  assert.notDeepEqual(rotateDaily(items, '2026-12-03', step).ordered, rotateDaily(items, '2026-12-04', step).ordered);
});

test('deterministic, total and safe on edge input', () => {
  const items = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(rotateDaily(items, '2026-12-03', 2), rotateDaily(items, '2026-12-03T23:59:00Z', 2));
  const { ordered } = rotateDaily(items, '2026-12-03', 2);
  assert.deepEqual([...ordered].sort(), items, 'rotation keeps every item once');
  assert.deepEqual(items, ['a', 'b', 'c', 'd', 'e'], 'input not mutated');
  assert.deepEqual(rotateDaily([], '2026-12-03', 4), { ordered: [], start: 0, step: 0 });
  assert.equal(rotateDaily(items, '', 2).start, 0, 'bad date falls back to day 0');
  assert.equal(rotateDaily(items, '2026-12-03', 0).ordered.length, 5, 'bad step falls back to 1');
  assert.equal(rotateDaily(items, '2026-12-03', 99).ordered.length, 5, 'step larger than the list');
});

test('a run that finishes only one item still reaches every item (review finding, BRO-8698)', () => {
  // A slow night can finish one show, not four. The start must visit every
  // position, so the step may not share a factor with n (44 = 4 * 11).
  for (const n of [43, 44, 42, 2, 1]) {
    const items = Array.from({ length: n }, (_, i) => i);
    const starts = new Set(days('2026-12-03', n).map(d => rotateDaily(items, d, 4).ordered[0]));
    assert.equal(starts.size, n, `n=${n}: some item never starts a run`);
  }
  assert.equal(rotateDaily(Array(44).fill(0), '2026-12-03', 4).step, 3);
  assert.equal(rotateDaily(Array(43).fill(0), '2026-12-03', 4).step, 4);
  // Today's real list: 36 shows. Lowering alone fell to step 1 (a 36-night cycle).
  assert.equal(rotateDaily(Array(30).fill(0), '2026-12-03', 4).step, 7);
  assert.equal(rotateDaily(Array(36).fill(0), '2026-12-03', 4).step, 5);
});

test('takeDaily: a cap smaller than the pool reaches every item across days (BRO-8702, audit-opening-dates)', async () => {
  const { takeDaily } = require('./run-rotation.js');
  const items = Array.from({ length: 10 }, (_, i) => `show-${i}`);
  const cap = 8;
  assert.equal(takeDaily(items, '2026-12-03', cap).length, cap);
  const seen = new Set();
  for (const d of days('2026-12-03', Math.ceil(items.length / cap) + 1)) takeDaily(items, d, cap).forEach(x => seen.add(x));
  assert.equal(seen.size, items.length, 'the tail never gets a turn');
  assert.notDeepEqual(takeDaily(items, '2026-12-03', cap), takeDaily(items, '2026-12-04', cap));
  assert.deepEqual(takeDaily(items.slice(0, 3), '2026-12-03', cap).sort(), items.slice(0, 3), 'pool under cap: all items');
});
