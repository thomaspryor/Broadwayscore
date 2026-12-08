// BRO-8898 class guard: after its last pass the sweep keeps draining the Wayback prefix queue instead of leaving it to the
// nightly's 25 min a night (5941 queued 2026-12-07 would take months), and the drain always ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const W = require('./gap-url-find-sweep.js');

test('finalDrainNext runs while work is queued and stops on empty, deadline or a long idle streak', () => {
  const base = { queueLeft: 5941, deadlineMs: 2000, now: 1000, idleStreak: 0 };
  assert.equal(W.finalDrainNext(base), 'run');
  assert.equal(W.finalDrainNext({ ...base, queueLeft: 0 }), 'stop:empty');
  assert.equal(W.finalDrainNext({ ...base, now: 2000 }), 'stop:deadline');
  assert.equal(W.finalDrainNext({ ...base, idleStreak: 5 }), 'run');
  assert.equal(W.finalDrainNext({ ...base, idleStreak: 6 }), 'stop:idle');
});

test('parseLaneTail reads the lane\'s real last lines', () => {
  assert.deepEqual(W.parseLaneTail('wayback-prefix-lane: ran 34, cached 12, host-refused 0, failed 22 (dropped 0), unblocked 12 review(s), 5937 left; stopped: backoff_exceeds_budget'), { cached: 12, left: 5937 });
  assert.deepEqual(W.parseLaneTail('wayback-prefix-lane: 5666 queued on 146 host(s); oldest 24.1h; refused hosts: nytimes.com'), { cached: null, left: 5666 });
  assert.deepEqual(W.parseLaneTail(''), { cached: null, left: null });
});

test('the sweep runs the final drain after its last pass, before the terminal report', () => {
  const src = fs.readFileSync(path.join(here, '..', 'gap-url-find-sweep.js'), 'utf8');
  const drain = src.indexOf('await finalDrain(cfg)');
  const report = src.indexOf('terminalReport({ ownerBatch: !cfg.limit })');
  assert.ok(drain > 0 && drain < report, 'finalDrain is awaited before terminalReport');
  assert.match(src, /runLaneGap\(chunk, 'final drain', 'normal'\)/);
  assert.match(src, /W\.finalDrainNext\(/);
});

test('the drain defaults long enough to empty the measured queue (BRO-8898: ~480 cached/day, 5860 queued)', () => {
  const src = fs.readFileSync(path.join(here, '..', 'gap-url-find-sweep.js'), 'utf8');
  const m = /SWEEP_DRAIN_H === ''\s*\?\s*(\d+)/.exec(src);
  assert.ok(m, 'default drain hours found');
  assert.ok(Number(m[1]) * 480 / 24 >= 5860, `default ${m[1]}h drains the queue`);
});
