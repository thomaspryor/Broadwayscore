#!/usr/bin/env node
// BRO-8970: demo pin decision tests. Requires the real decide() (no copied logic).
const assert = require('assert');
const { decide, isLive, parseHours, DEFAULT_HOURS } = require('./lib/demo-pin');

const now = Date.parse('2026-12-08T03:20:00Z');
const live = { ref: 'claude/feature-x', expires: '2026-12-10T02:47:00Z' };
const expired = { ref: 'claude/feature-x', expires: '2026-12-08T03:00:00Z' };
let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('REGRESSION: schedule run skips while a live pin points at a branch', () => {
  const d = decide({ event: 'schedule', ref: '', pin: live, now });
  assert.strictEqual(d.skip, true);
  assert.strictEqual(d.pinAction, 'none');
});
t('push to main skips while pinned', () => {
  assert.strictEqual(decide({ event: 'push', ref: '', pin: live, now }).skip, true);
});
t('schedule deploys main when no pin', () => {
  const d = decide({ event: 'schedule', pin: {}, now });
  assert.strictEqual(d.skip, false);
  assert.strictEqual(d.effectiveRef, 'main');
});
t('schedule deploys main when pin expired', () => {
  assert.strictEqual(decide({ event: 'schedule', pin: expired, now }).skip, false);
});
t('dispatch of a branch sets a 48h pin by default', () => {
  const d = decide({ event: 'workflow_dispatch', ref: 'claude/b', pin: {}, now });
  assert.strictEqual(d.pinAction, 'set');
  assert.strictEqual(d.skip, false);
  assert.strictEqual(Date.parse(d.newPin.expires) - now, DEFAULT_HOURS * 3600 * 1000);
});
t('pin_hours is honored and capped', () => {
  const d = decide({ event: 'workflow_dispatch', ref: 'b', pinHours: '6', pin: {}, now });
  assert.strictEqual(Date.parse(d.newPin.expires) - now, 6 * 3600 * 1000);
  assert.ok(parseHours('99999') <= 24 * 14);
  assert.strictEqual(parseHours('abc'), DEFAULT_HOURS);
  assert.strictEqual(parseHours('-3'), DEFAULT_HOURS);
});
t('dispatch of main clears the pin and deploys main', () => {
  const d = decide({ event: 'workflow_dispatch', ref: 'main', pin: live, now });
  assert.strictEqual(d.pinAction, 'clear');
  assert.strictEqual(d.effectiveRef, 'main');
});
t('release_pin forces main even if a branch ref is given', () => {
  const d = decide({ event: 'workflow_dispatch', ref: 'claude/b', release: 'true', pin: live, now });
  assert.strictEqual(d.pinAction, 'clear');
  assert.strictEqual(d.effectiveRef, 'main');
});
t('a new dispatch of a different branch replaces the pin', () => {
  const d = decide({ event: 'workflow_dispatch', ref: 'other', pin: live, now });
  assert.strictEqual(d.newPin.ref, 'other');
});
t('isLive handles junk', () => {
  assert.strictEqual(isLive(null, now), false);
  assert.strictEqual(isLive({ ref: 'x', expires: 'garbage' }, now), false);
  assert.strictEqual(isLive({}, now), false);
});
console.log(`${n} passed`);
