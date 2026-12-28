import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const { bdBreakerHealth } = createRequire(import.meta.url)('./bd-breaker-health.js');

const now = new Date('2026-12-25T12:00:00Z');
const zone = 'web_unlocker2';
const trip = (day, key = `bd-circuit-breaker-${zone}`) => ({ conditionKey: key, to: 'tripped', day });
const state = (day = '2026-12-25', billedReqs = 406) => ({ zones: { [zone]: { day, billedReqs } }, updatedAt: '2026-12-25T09:38:59Z' });

test('busy exempt opening-night traffic with no trips is healthy, whatever the billed total', () => {
  // 2026-12-11 billed 2,671 requests and never tripped: the old probe called that a failure (BRO-7285 reopen).
  assert.equal(bdBreakerHealth({ rows: [trip('2026-12-12')], state: state(undefined, 2671), zone, now }).ok, true);
});

test('a breaker that trips on more than 5 of 14 days fails; old trips and other zones do not count', () => {
  const six = ['14', '15', '17', '19', '21', '23'].map((d) => trip(`2026-12-${d}`));
  assert.deepEqual([bdBreakerHealth({ rows: six, state: state(), zone, now }).ok, bdBreakerHealth({ rows: six, state: state(), zone, now }).tripDays], [false, 6]);
  assert.equal(bdBreakerHealth({ rows: six.map((r) => ({ ...r, day: r.day.replace('-12-', '-11-') })), state: state(), zone, now }).tripDays, 0);
  assert.equal(bdBreakerHealth({ rows: six.map((r) => trip(r.day, 'bd-circuit-breaker-serp_api1')), state: state(), zone, now }).ok, true);
});

test('a missing breaker check, or a zone whose billing went unread while updatedAt kept moving, is not a pass', () => {
  assert.equal(bdBreakerHealth({ rows: [], state: state('2026-12-23'), zone, now }).ok, true);
  for (const s of [null, {}, state('2026-12-22'), state(null), { zones: {}, updatedAt: '2026-12-25T09:00:00Z' }]) {
    assert.equal(bdBreakerHealth({ rows: [], state: s, zone, now }).ok, false);
  }
});

test('the live probe judges through this function and carries no request ceiling of its own', () => {
  const src = fs.readFileSync(new URL('../verify-bd-shadow-cap.test.mjs', import.meta.url), 'utf8');
  assert.match(src, /bdBreakerHealth\(/);
  assert.doesNotMatch(src, /CEILING|unlockerReqs/);
});
