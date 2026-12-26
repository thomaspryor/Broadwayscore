import { createRequire } from 'module';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { shouldAttemptTb, nextTbState } = require('../../scripts/lib/tb-direct-backoff.js');

const T0 = Date.parse('2026-12-07T12:00:00Z');
const MIN = 60000;

test('first three misses attempt every pass', () => {
  for (const m of [0, 1, 2]) assert.equal(shouldAttemptTb({ misses: m, lastAttemptAt: new Date(T0).toISOString() }, { nowMs: T0 + MIN }).attempt, true);
});
test('after three misses a pass inside the gap is skipped, and runs once the gap passes', () => {
  const state = { misses: 4, lastAttemptAt: new Date(T0).toISOString() };
  const early = shouldAttemptTb(state, { nowMs: T0 + 5 * MIN });
  assert.equal(early.attempt, false);
  assert.equal(early.waitMs, 10 * MIN);
  assert.equal(shouldAttemptTb(state, { nowMs: T0 + 15 * MIN }).attempt, true);
});
test('gap grows with misses and is shorter inside the opening window', () => {
  const state = { misses: 12, lastAttemptAt: new Date(T0).toISOString() };
  assert.equal(shouldAttemptTb(state, { nowMs: T0 + 30 * MIN }).attempt, false);
  assert.equal(shouldAttemptTb(state, { nowMs: T0 + 61 * MIN }).attempt, true);
  assert.equal(shouldAttemptTb(state, { nowMs: T0 + 16 * MIN, inOpeningWindow: true }).attempt, true);
});
test('force always attempts; missing or bad state attempts', () => {
  assert.equal(shouldAttemptTb({ misses: 50, lastAttemptAt: new Date(T0).toISOString() }, { nowMs: T0, force: true }).attempt, true);
  assert.equal(shouldAttemptTb({ misses: 9 }, { nowMs: T0 }).attempt, true);
  assert.equal(shouldAttemptTb(undefined, { nowMs: T0 }).attempt, true);
});
test('state: found resets, clean miss counts, budget stop does not count', () => {
  assert.equal(nextTbState({ misses: 7 }, { found: true }, T0).misses, 0);
  assert.equal(nextTbState({ misses: 7 }, { found: false, reason: 'all 5 candidates failed verification' }, T0).misses, 8);
  assert.equal(nextTbState({ misses: 7 }, { found: false, reason: 'time budget exhausted with 2 of 5 fetches never started' }, T0).misses, 7);
});
test('poller uses the schedule around tryTbDirectUrl and carries state through the backoff rewrite', () => {
  const src = fs.readFileSync(new URL('../../scripts/opening-night-poller.js', import.meta.url), 'utf8');
  assert.match(src, /shouldAttemptTb\(/);
  assert.match(src, /nextTbState\(/);
  assert.match(src, /tbDirect:\s*_tbDirectState/);
});
