// BRO-10323: pressure alerts clear from the watchdog sweep too, never inside the
// router's cooldown, and on any non-critical memory reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { recoveredKeys, resolveRecoveredPressure, DISK_KEY, MEMORY_KEY } = require('../../scripts/lib/pressure-alert-recovery.js');

const NOW = Date.parse('2026-12-30T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600 * 1000).toISOString();
function fakeRouter(hoursAgo) {
  const conditions = {
    [DISK_KEY]: { status: 'open', lastNotifiedAt: ago(hoursAgo) },
    [MEMORY_KEY]: { status: 'open', lastNotifiedAt: ago(hoursAgo) },
  };
  return {
    loadLedger: () => ({ conditions }),
    resolveCondition: (key) => { conditions[key].status = 'resolved'; return true; },
  };
}
const healthy = { freeGB: 100, floorGB: 20, marginGB: 4, memVerdict: { level: 'warning', critical: false }, env: {} };
const run = (reading, router, platform = 'darwin') => resolveRecoveredPressure(reading, { router, now: NOW, platform });

test('a healthy reading clears both alerts once the cooldown has passed, warning included', () => {
  assert.deepEqual(run(healthy, fakeRouter(7)), [DISK_KEY, MEMORY_KEY]);
});

test('nothing clears inside the cooldown, so a swing cannot notify again at once', () => {
  assert.deepEqual(run(healthy, fakeRouter(5)), []);
});

test('critical, unknown, disabled, tight disk and Linux clear nothing', () => {
  assert.deepEqual(recoveredKeys({ ...healthy, freeGB: 23, memVerdict: { critical: true } }), []);
  assert.deepEqual(recoveredKeys({ ...healthy, freeGB: null, memVerdict: null }), []);
  assert.deepEqual(recoveredKeys({ ...healthy, floorGB: 0, env: { BSC_DISPATCH_MEM_GUARD: '0' } }), []);
  assert.deepEqual(run(healthy, fakeRouter(7), 'linux'), []);
});

test('the watchdog sweep calls the recovery', () => {
  const src = fs.readFileSync(new URL('../../scripts/dispatch-watchdog.js', import.meta.url), 'utf8');
  assert.match(src, /^\s*require\('\.\/lib\/pressure-alert-recovery\.js'\)\.resolveRecoveredPressure\(\{/m);
});
