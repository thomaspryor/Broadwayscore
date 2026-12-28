// BRO-9733: Talkin' Broadway guess schedule. Broadway keeps a 60-minute cap (30-minute owner target); other markets
// stretch to 4 hours outside the opening window (12-hour target); the opening window is unchanged for everyone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { shouldAttemptTb, minGapMs, tbInOpeningWindow, tbSlowTrickle } = require('./tb-direct-backoff.js');
const { isInOpeningWindow } = require('./opening-window-backoff.js');

const H = 3600000;
test('non-Broadway outside the window waits up to 4h after many misses; never beyond 12h target', () => {
  assert.equal(minGapMs(20, false, true), 4 * H);
  assert.ok(minGapMs(1000, false, true) <= 12 * H);
});
test('Broadway outside the window stays at the 60-minute cap', () => {
  assert.equal(minGapMs(20, false, false), 1 * H);
});
test('opening window cadence is unchanged for every market', () => {
  assert.equal(minGapMs(20, true, true), 15 * 60000);
  assert.equal(minGapMs(20, true, false), 15 * 60000);
});
test('shouldAttemptTb honours the slow-trickle gap', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  const state = { misses: 20, lastAttemptAt: new Date(now - 2 * H).toISOString() };
  assert.equal(shouldAttemptTb(state, { nowMs: now, slowTrickle: true }).attempt, false);
  assert.equal(shouldAttemptTb(state, { nowMs: now, slowTrickle: false }).attempt, true);
  assert.equal(shouldAttemptTb(state, { nowMs: now, slowTrickle: true, force: true }).attempt, true);
});
test('missing openingDate or category: never slowed', () => {
  assert.equal(tbInOpeningWindow({ category: 'off-broadway' }, isInOpeningWindow), true);
  assert.equal(tbInOpeningWindow({ category: 'broadway' }, isInOpeningWindow), true);
  assert.equal(tbSlowTrickle({ category: 'off-broadway' }), false);
  assert.equal(tbSlowTrickle({ openingDate: '2026-11-01' }), false);
  assert.equal(tbSlowTrickle({ category: 'broadway', openingDate: '2026-11-01' }), false);
  assert.equal(tbSlowTrickle({ category: 'west-end', openingDate: '2026-11-01' }), true);
  const now = new Date('2026-12-21T12:00:00Z');
  assert.equal(tbInOpeningWindow({ category: 'off-broadway', openingDate: '2026-12-20' }, isInOpeningWindow, now), true);
  assert.equal(tbInOpeningWindow({ category: 'off-broadway', openingDate: '2026-11-01' }, isInOpeningWindow, now), false);
});
