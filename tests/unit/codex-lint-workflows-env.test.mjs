// BRO-9555: the Codex land check must run lint-workflows the way land.yml does, including the
// live-data-lane step. Without LAND_BASE that step is skipped, so Codex pushed land refs whose
// new tests read live data and land.yml refused them (land/codex-bro-9452, land/codex-bro-9652).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { lintWorkflowsGateEnv } = require('../../scripts/lib/codex-runner.js');
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('lint-workflows gate env sets the base and arms live-data-lane', () => {
  const env = lintWorkflowsGateEnv('0133c4973abc', {});
  assert.equal(env.GAUNTLET_GATES, 'lint-workflows');
  assert.equal(env.LAND_BASE, '0133c4973abc');
  assert.equal(env.LAND_LIVE_DATA_LANE_ARMED, '1');
  assert.equal(lintWorkflowsGateEnv('abc', { LAND_LIVE_DATA_LANE_ARMED: '0' }).LAND_LIVE_DATA_LANE_ARMED, '0', 'kill switch');
  assert.throws(() => lintWorkflowsGateEnv(''), /base commit required/);
  assert.throws(() => lintWorkflowsGateEnv(undefined), /base commit required/);
});

test('the gauntlet still keys live-data-lane on the same variable names', () => {
  const sh = read('scripts/lib/land-gauntlet.sh');
  assert.match(sh, /if \[ -n "\$\{LAND_BASE:-\}" \] && \[ -f scripts\/live-data-lane\.js \]/);
  assert.match(sh, /LAND_LIVE_DATA_LANE_ARMED/);
});

test('the Codex runner passes that env to its lint-workflows run', () => {
  const src = read('scripts/codex/daily-runner.js');
  const fn = src.slice(src.indexOf('function lintWorkflows('), src.indexOf('function cleanTree('));
  assert.ok(fn.length > 0, 'lintWorkflows() not found in daily-runner.js');
  assert.match(fn, /env: R\.lintWorkflowsGateEnv\(cardBase\)/);
});
