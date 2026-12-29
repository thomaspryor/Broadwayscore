// BRO-8909: every advisory step (continue-on-error) in the deploy job runs AFTER "Deploy to Production", so it never
// sits on the path to live (the fs-read guard alone cost 60s before the deploy, run 47750088535). The two armed size
// guards stay BEFORE the deploy: they gate it. A pre-deploy advisory must be named here with the reason it cannot move.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

const DEPLOY = 'Deploy to Production';
// step name prefix -> why it must stay before the deploy
export const PRE_DEPLOY_ADVISORY_ALLOWLIST = {
  'Check runtime env names': 'reads the pulled env before Build; seconds, and a missing name is only useful before the build',
  'Close Predict the Score': 'must close server-side score calls before the build publishes the review (BRO-7857); seconds',
  'Sitemap URL count vs live': 'compares the build with the LIVE sitemap; after the deploy live IS this build, so the guard would be inert',
  'Supersede older pending deploys': 'decision step: its outputs decide whether this run deploys at all',
};
const BLOCKING_BEFORE_DEPLOY = [
  "Guard — traced function size under Vercel's 250 MB limit",
  "Guard — PACKAGED function size under Vercel's 250 MB limit",
];

export function loadSteps(path = '../../.github/workflows/vercel-deploy.yml') {
  const y = yaml.load(readFileSync(new URL(path, import.meta.url), 'utf8'));
  return y.jobs.deploy.steps;
}
const isAdvisory = (s) => s['continue-on-error'] === true;
const allowed = (s) => Object.keys(PRE_DEPLOY_ADVISORY_ALLOWLIST).some((p) => String(s.name).startsWith(p));

// Not advisory: the retry right after it has no continue-on-error (BRO-10190, root-checkout-retry.test.mjs).
const isFirstCheckout = (s) => s.id === 'root_checkout';

/** Names of advisory steps that run before the deploy and are not allowlisted. */
export function misplacedAdvisories(steps) {
  const at = steps.findIndex((s) => s.name === DEPLOY);
  if (at < 0) return ['<no Deploy to Production step>'];
  return steps.slice(0, at).filter((s) => isAdvisory(s) && !allowed(s) && !isFirstCheckout(s)).map((s) => s.name);
}

test('no un-allowlisted advisory step runs before Deploy to Production', () => {
  assert.deepEqual(misplacedAdvisories(loadSteps()), []);
});

test('the five known advisory guards: four after the deploy, sitemap before', () => {
  const steps = loadSteps();
  const idx = (p) => steps.findIndex((s) => String(s.name).startsWith(p));
  const d = idx(DEPLOY);
  for (const p of ['Guard — serverless function size early warning', 'Guard — held-feature copy', 'Guard — coverage-floor snapshot', 'Guard — no route fs-reads']) {
    assert.ok(idx(p) > d, `${p} must run after ${DEPLOY}`);
  }
  assert.ok(idx('Sitemap URL count vs live') < d);
});

test('the armed size guards still gate the deploy (before it, not advisory)', () => {
  const steps = loadSteps();
  const d = steps.findIndex((s) => s.name === DEPLOY);
  for (const n of BLOCKING_BEFORE_DEPLOY) {
    const i = steps.findIndex((s) => s.name === n);
    assert.ok(i >= 0 && i < d, `${n} must be before ${DEPLOY}`);
    assert.ok(!isAdvisory(steps[i]), `${n} must block`);
  }
});

const MOVED_GUARDS = ['Guard — serverless function size early warning', 'Guard — held-feature copy absent', 'Guard — coverage-floor snapshot traced', 'Guard — no route fs-reads'];

test('moved advisories are named, advisory, bounded, and run only after a successful, non-superseded deploy', () => {
  const steps = loadSteps();
  const d = steps.findIndex((s) => s.name === DEPLOY);
  for (const prefix of MOVED_GUARDS) {
    const s = steps.slice(d + 1).find((x) => x.name.startsWith(prefix));
    assert.ok(s, `${prefix} must exist after ${DEPLOY}`);
    assert.ok(isAdvisory(s), `${s.name} must stay advisory (continue-on-error)`);
    assert.ok(s['timeout-minutes'] > 0 && s['timeout-minutes'] <= 5, `${s.name} needs a short timeout`);
    // No always()/!cancelled() && steps.build...: 3+ of those make `build` an anchor for workflow-anchored-jobs-fail-closed. The implicit success() skips on cancel and failure, which is wanted here.
    assert.doesNotMatch(s.if, /always\(\)|cancelled\(\)/, `${s.name} must not use an anchor-shaped condition`);
    assert.match(s.if, /steps\.deploy\.outcome == 'success'/, `${s.name} must not delay a failed deploy's notification`);
    assert.match(s.if, /steps\.deploy\.outputs\.superseded != 'true'/, s.name);
  }
});

test('class guard bites: a pre-deploy advisory is reported', () => {
  const bad = [{ name: 'x guard', 'continue-on-error': true }, { name: DEPLOY }];
  assert.deepEqual(misplacedAdvisories(bad), ['x guard']);
  assert.deepEqual(misplacedAdvisories([{ name: 'Sitemap URL count vs live (advisory)', 'continue-on-error': true }, { name: DEPLOY }]), []);
});
