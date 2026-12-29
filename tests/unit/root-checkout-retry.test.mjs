// RULE21 BRO-10190: regression coverage for the advisory detector.
// This does not certify rollout: the named workflows still need changes and
// a linked live timeout/retry rehearsal before this card can close.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const { scanRootCheckoutRetries, scheduledCheckoutAdvisory } = require('../../scripts/lib/root-checkout-retry.js');
const pin = 'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09';

function fixture() {
  const first = {
    uses: pin, id: 'checkout_first', 'timeout-minutes': 5, 'continue-on-error': true,
    with: { ref: 'main', 'fetch-depth': 0, filter: 'blob:none', 'sparse-checkout': 'scripts\nsrc\n' },
  };
  const retry = { uses: pin, 'timeout-minutes': 5,
    if: "steps.checkout_first.outcome != 'success'", with: structuredClone(first.with) };
  return { on: { schedule: [{ cron: '0 0 * * *' }] }, jobs: {
    build: { 'runs-on': 'ubuntu-latest', 'timeout-minutes': 30, steps: [first, retry, { run: 'echo ready' }] },
  } };
}

const scan = workflow => scanRootCheckoutRetries(yaml.dump(workflow));

test('bounded pinned checkout with the same inputs and an outcome retry passes', () => {
  const result = scan(fixture());
  assert.equal(result.roots.length, 1);
  assert.equal(result.scheduled, true);
  assert.deepEqual(result.findings, []);
});

test('removing a retry or either timeout is detected independently in each job', () => {
  for (const mutate of [
    steps => steps.splice(1, 1),
    steps => delete steps[0]['timeout-minutes'],
    steps => delete steps[1]['timeout-minutes'],
    steps => delete steps[0].id,
    steps => delete steps[0]['continue-on-error'],
    steps => { steps[1]['continue-on-error'] = true; },
  ]) {
    const workflow = fixture();
    workflow.jobs.other = structuredClone(workflow.jobs.build);
    mutate(workflow.jobs.build.steps);
    assert.deepEqual(scan(workflow).findings.map(row => row.job), ['build']);
  }
});

test('a job timeout or low-speed git settings do not bound the checkout step', () => {
  const workflow = fixture();
  workflow.jobs.build.steps.splice(1, 1);
  delete workflow.jobs.build.steps[0]['timeout-minutes'];
  workflow.jobs.build.steps.unshift({ run: 'git config --global http.lowSpeedTime 45' });
  const [finding] = scan(workflow).findings;
  assert.equal(finding.step, 2);
  assert.ok(finding.reasons.some(reason => reason.includes('first attempt needs a timeout')));
  assert.ok(finding.reasons.includes('missing adjacent root checkout retry'));
});

test('failure-only, conclusion, wrong-id and unconditional retries are rejected', () => {
  for (const condition of [undefined, 'failure()', "steps.checkout_first.outcome == 'failure'",
    "steps.checkout_first.conclusion != 'success'", "steps.other.outcome != 'success'",
    "steps.checkout_first.outcome != 'success' || true", "steps.checkout_first.outcome != 'success' && false"]) {
    const workflow = fixture();
    workflow.jobs.build.steps[1].if = condition;
    assert.ok(scan(workflow).findings[0].reasons.some(reason => reason.startsWith('retry must test')));
  }
  for (const condition of ["${{ steps.checkout_first.outcome != 'success' }}",
    "always() && steps.checkout_first.outcome != 'success'",
    "${{ !cancelled() && steps.checkout_first.outcome != 'success' }}"]) {
    const workflow = fixture();
    workflow.jobs.build.steps[1].if = condition;
    assert.deepEqual(scan(workflow).findings, []);
  }
});

test('the retry preserves pin, ref, fetch depth, sparse checkout and environment', () => {
  for (const mutate of [
    step => { step.uses = 'actions/checkout@' + 'a'.repeat(40); },
    step => { step.with.ref = 'other'; },
    step => { step.with['fetch-depth'] = 1; },
    step => { delete step.with['sparse-checkout']; },
    step => { step.env = { EXAMPLE: 'different' }; },
  ]) {
    const workflow = fixture();
    mutate(workflow.jobs.build.steps[1]);
    assert.ok(scan(workflow).findings[0].reasons.some(reason => reason.startsWith('retry must preserve')));
  }
  const workflow = fixture();
  workflow.jobs.build.steps[0].uses = workflow.jobs.build.steps[1].uses = 'actions/checkout@v5';
  assert.ok(scan(workflow).findings[0].reasons.includes('checkout must retain a fixed commit pin'));
});

test('nested checkouts and later refresh checkouts are not root attempts', () => {
  const workflow = fixture();
  workflow.jobs.build.steps.unshift({ uses: pin, with: { path: 'private-data' } });
  workflow.jobs.build.steps.push({ uses: pin });
  workflow.jobs.nested = { steps: [{ uses: pin, with: { path: 'other' } }] };
  workflow.jobs.reusable = { uses: './.github/workflows/other.yml' };
  assert.equal(scan(workflow).roots.length, 1);
  assert.deepEqual(scan(workflow).findings, []);
  for (const destination of ['.', './', '${{ github.workspace }}']) {
    for (const step of workflow.jobs.build.steps.slice(1, 3)) step.with.path = destination;
    assert.deepEqual(scan(workflow).findings, []);
  }
});

test('invalid limits, duplicate ids and insufficient job budget are reported', () => {
  for (const minutes of [0, -1, 6, '5', '${{ inputs.timeout }}']) {
    const workflow = fixture();
    workflow.jobs.build.steps[0]['timeout-minutes'] = minutes;
    assert.ok(scan(workflow).findings.length);
  }
  const workflow = fixture();
  workflow.jobs.build['timeout-minutes'] = 10;
  workflow.jobs.build.steps[1].id = 'checkout_first';
  const reasons = scan(workflow).findings[0].reasons;
  assert.ok(reasons.includes('job timeout leaves no headroom after both checkout attempts'));
  assert.ok(reasons.includes('first attempt id must be unique'));
});

test('advisory lists scheduled offenders and ignores manual-only workflows', () => {
  const workflow = fixture();
  workflow.jobs.build.steps.splice(1, 1);
  const rows = scheduledCheckoutAdvisory('example.yml', yaml.dump(workflow));
  assert.equal(rows.length, 1);
  assert.match(rows[0], /example.yml: job build, step 1: missing adjacent root checkout retry/);
  workflow.on = { workflow_dispatch: {} };
  assert.deepEqual(scheduledCheckoutAdvisory('manual.yml', yaml.dump(workflow)), []);
  // YAML formatting and comments cannot disguise a real cron or invent one.
  const inline = "'on': {schedule: [{cron: '0 0 * * *'}]}\n" + yaml.dump({ jobs: workflow.jobs });
  assert.equal(scheduledCheckoutAdvisory('inline.yml', inline).length, 1);
  assert.deepEqual(scheduledCheckoutAdvisory('comment.yml', '# schedule:\n' + yaml.dump(workflow)), []);
});

test('existing hygiene caller invokes the advisory without adding it to blocking violations', () => {
  const source = readFileSync(new URL('../../scripts/audit-workflow-hygiene.js', import.meta.url), 'utf8');
  assert.match(source, /require\('\.\/lib\/root-checkout-retry\.js'\)/);
  assert.match(source, /rootCheckoutFindings\.push\(\.\.\.scheduledCheckoutAdvisory\(file, raw\)\)/);
  assert.doesNotMatch(source, /violations\.rootCheckout|total\s*\+=\s*rootCheckout/);
});
