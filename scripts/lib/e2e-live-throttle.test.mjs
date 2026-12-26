// BRO-9750: live-site E2E runs at most hourly on main pushes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import yaml from 'js-yaml';

const require = createRequire(import.meta.url);
const { decide, JOB_NAME, LIVE_STEP, WAIT_STEP } = require('./e2e-live-throttle.js');
const { signaturesToResolve } = require('./main-red-streak.js');

const NOW = Date.parse('2026-12-22T12:00:00Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const step = (name, conclusion, min) => ({ name, status: conclusion ? 'completed' : 'in_progress', conclusion, started_at: ago(min) });
const done = (conclusion, min) => ({ name: JOB_NAME, status: 'completed', conclusion, steps: [step(LIVE_STEP, conclusion, min)] });
const run = (jobs) => decide(jobs, NOW).run;

test('a recent pass skips; an old one or none runs', () => {
  assert.equal(run([done('success', 59)]), false);
  assert.equal(run([done('success', 61)]), true);
  assert.equal(run([]), true);
});

test('a failed live run lifts the limit until a newer one passes', () => {
  assert.equal(run([done('failure', 10), done('success', 30)]), true);
  assert.equal(run([done('success', 10), done('failure', 30)]), false);
  const pending = { name: JOB_NAME, status: 'in_progress', steps: [step(LIVE_STEP, null, 1)] };
  assert.equal(run([pending, done('failure', 10)]), true);
});

test('a job waiting for its deploy, or testing now, holds the slot', () => {
  assert.equal(run([{ name: JOB_NAME, status: 'in_progress', steps: [step(WAIT_STEP, null, 5)] }]), false);
  assert.equal(run([{ name: JOB_NAME, status: 'in_progress', steps: [step(LIVE_STEP, null, 1)] }]), false);
});

test('throttled, cancelled and unrelated jobs do not count as live runs', () => {
  assert.equal(run([done('skipped', 5)]), true);
  assert.equal(run([{ name: JOB_NAME, status: 'completed', conclusion: 'cancelled', steps: [step(WAIT_STEP, 'cancelled', 5)] }]), true);
  assert.equal(run([{ ...done('success', 5), name: 'Unit Tests' }]), true);
  const wrapping = { name: JOB_NAME, status: 'in_progress', steps: [step(WAIT_STEP, 'success', 9), step(LIVE_STEP, 'cancelled', 5)] };
  assert.equal(run([wrapping]), true);
});

test('a throttled green job does not resolve an open E2E red alert', () => {
  const key = 'test-yml:red:E2E Tests:feedface';
  const job = (c) => ({ jobs: [{ name: JOB_NAME, conclusion: 'success', steps: [{ name: LIVE_STEP, conclusion: c }] }] });
  assert.deepEqual(signaturesToResolve([key], job('skipped'), []), []);
  assert.deepEqual(signaturesToResolve([key], job('success'), []), [key]);
});

test('every live-site step in the job obeys the gate, which comes first and fails open', () => {
  const wf = yaml.load(fs.readFileSync(new URL('../../.github/workflows/test.yml', import.meta.url), 'utf8'));
  const { name, steps } = wf.jobs['e2e-tests'];
  assert.equal(name, JOB_NAME);
  const gate = steps.findIndex((s) => s.id === 'live_gate');
  assert.ok(gate >= 0);
  assert.equal(steps[gate]['continue-on-error'], true);
  const live = steps.filter((s) => /playwright test|e2e-await-deploy/.test(s.run || ''));
  assert.deepEqual(live.map((s) => s.name).slice(0, 2), [WAIT_STEP, LIVE_STEP]);
  assert.equal(live.length, 3);
  // When unit tests fail the gate never answers; the advisory step must not load the site on its own.
  assert.match(String(live[2].if), /steps\.e2e_live\.outcome != 'skipped'/);
  for (const s of live) {
    assert.ok(steps.indexOf(s) > gate, s.name);
    assert.match(String(s.if), /steps\.live_gate\.outputs\.run != 'false'/, s.name);
  }
});
