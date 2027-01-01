// BRO-10404 / RULE21: a process timeout is incomplete evidence, not a red test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runTestGate, testChildEnv, TEST_GATE_CI_TIMEOUT_MS } = require('./merge-post-merge-test-gate.js');
const changedFiles = ['scripts/lib/contract.js'];
const green = { status: 0, stdout: 'TAP version 13\nok 1 - contract\n1..1\n# tests 1\n# pass 1\n# fail 0\n' };
const red = { status: 1, stdout: "not ok 1 - contract\n  ---\n  location: 'scripts/lib/contract.test.mjs:1:1'\n  failureType: 'testCodeFailure'\n  error: 'contract regressed'\n  ...\n1..1\n# tests 1\n# pass 0\n# fail 1\n" };
const timedOut = (extra = {}) => ({
  status: null, signal: 'SIGTERM', stdout: '',
  error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' }), ...extra,
});

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'merged-tree-timeout-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  fs.mkdirSync(path.join(cwd, 'scripts/lib'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'scripts/lib/contract.test.mjs'), "import {test} from 'node:test'; test('contract', () => {});\n");
  return cwd;
}

function replay(t, outcomes, options = {}) {
  const cwd = fixture(t);
  const calls = [];
  const result = runTestGate({
    cwd, changedFiles, env: { MERGE_TEST_GATE_NO_LOAD_SCALING: '1' },
    makeBaselineCheckout: () => assert.fail('an incomplete run must not consult the baseline'),
    execFn: (root, files, cap) => {
      calls.push({ root, files, cap });
      assert.ok(outcomes.length, 'retry must be bounded');
      return outcomes.shift();
    }, ...options,
  });
  return { result, calls };
}

for (const status of [null, 1, 0]) {
  test(`timeout (status ${status}) then green rechecks the same tree once`, (t) => {
    const { result, calls } = replay(t, [timedOut({ status }), green]);
    assert.equal(result.passed, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], calls[0], 'same checkout, full selection and bounded cap');
    assert.equal(calls[0].cap, TEST_GATE_CI_TIMEOUT_MS);
    assert.match(result.output, /timed out.*ETIMEDOUT.*re-ran once/s);
    assert.match(result.reason, /passed on re-run after a timeout/);
  });
}

for (const status of [null, 0]) {
  test(`a second timeout (status ${status}) refuses without a third run or baseline comparison`, (t) => {
    const { result, calls } = replay(t, [timedOut(), timedOut({ status })]);
    assert.equal(result.passed, false);
    assert.equal(calls.length, 2);
    assert.match(result.reason, /killed before finishing.*baseline NOT consulted/);
  });
}

test('a timeout that already reported a real failure is not retried or cleared', (t) => {
  const { result, calls } = replay(t, [timedOut({ stdout: red.stdout })]);
  assert.equal(result.passed, false);
  assert.equal(calls.length, 1);
  assert.match(result.output, /contract regressed/);
});

test('a real failure after the timeout retry still blocks against a green baseline', (t) => {
  const baseline = fixture(t);
  const { result, calls } = replay(t, [timedOut(), red, green], {
    makeBaselineCheckout: () => ({ dir: baseline, prepared: true }),
    removeBaselineCheckout: () => {}, staleCopiesFn: () => [],
  });
  assert.equal(result.passed, false);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].root, baseline);
  assert.match(result.reason, /1 new, 0 pre-existing/);
});

test('a real red test is never retried as a timeout, even if its message names ETIMEDOUT', (t) => {
  const { result, calls } = replay(t, [{ ...red, stderr: 'ETIMEDOUT in an assertion' }], { makeBaselineCheckout: null });
  assert.equal(result.passed, false);
  assert.equal(calls.length, 1);
});

test('a clean run needs no retry', (t) => {
  const { result, calls } = replay(t, [green]);
  assert.equal(result.passed, true);
  assert.equal(calls.length, 1);
});

test('the existing retry opt-out also disables timeout retries', (t) => {
  const { result, calls } = replay(t, [timedOut()], { retryUnparseable: false });
  assert.equal(result.passed, false);
  assert.equal(calls.length, 1);
});

test('legacy local merges do not retry past their 15-minute push lock', (t) => {
  const { result, calls } = replay(t, [timedOut()], { env: {} });
  assert.equal(result.passed, false);
  assert.equal(calls.length, 1);
});

test('real child timeout is followed by a complete passing test run', (t) => {
  const cwd = fixture(t);
  let calls = 0;
  const result = runTestGate({
    cwd, changedFiles, env: { MERGE_TEST_GATE_NO_LOAD_SCALING: '1' },
    execFn: (root, files) => {
      calls++;
      const args = calls === 1 ? ['-e', 'setTimeout(() => {}, 10000)'] : ['--test', '--test-reporter=tap', ...files];
      const run = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: testChildEnv(process.env), timeout: calls === 1 ? 100 : 10000 });
      if (calls === 1) assert.equal(run.error?.code, 'ETIMEDOUT');
      return run;
    },
  });
  assert.equal(result.passed, true, result.reason);
  assert.equal(calls, 2);
  assert.match(result.output, /# pass 1/);
});
