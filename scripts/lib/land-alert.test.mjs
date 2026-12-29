/**
 * land-alert.test.mjs — drives the REAL buildLandAlert()/sendLandAlert()/
 * resolveLandAlert() (rule 15: require(), never a copy) with the router
 * injected, so no ledger is ever touched.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import childProcess from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { conditionKeyFor, buildLandAlert, sendLandAlert, resolveLandAlert, DEFAULT_COOLDOWN_HOURS } = require('./land-alert.js');

test('conditionKeyFor: one stable key per branch, refs/heads/ stripped', () => {
  assert.equal(conditionKeyFor('land/foo'), 'land:land/foo');
  assert.equal(conditionKeyFor('refs/heads/land/foo'), 'land:land/foo');
});

test('buildLandAlert: digest disposition, gate + branch in the title, ref-kept wording, clipped detail', () => {
  const a = buildLandAlert({
    branch: 'refs/heads/land/test-red',
    gate: 'unit-tests',
    runUrl: 'https://github.com/x/y/actions/runs/1',
    sha: '0123456789abcdef0123456789abcdef01234567',
    detail: `not ok 1 - boom\n${'x'.repeat(1000)}`,
  });
  assert.equal(a.conditionKey, 'land:land/test-red');
  assert.equal(a.disposition, 'digest');
  assert.equal(a.severity, 'error');
  assert.equal(a.cooldownHours, DEFAULT_COOLDOWN_HOURS);
  assert.equal(a.title, 'Landing blocked: unit-tests red on land/test-red');
  assert.match(a.description, /unit-tests gate went red at 0123456789/);
  assert.match(a.description, /ref was left in place and nothing was pushed/);
  assert.match(a.description, /Run: https:\/\/github\.com\/x\/y\/actions\/runs\/1/);
  assert.ok(a.description.length < 700, `description should be clipped, got ${a.description.length}`);
  assert.match(a.hint, /gh api -X DELETE .*refs\/heads\/land\/test-red/);
  assert.deepEqual(a.fields.map(f => f.name), ['branch', 'gate', 'tip', 'run']);
});

test('buildLandAlert refuses a missing branch or gate', () => {
  assert.throws(() => buildLandAlert({ gate: 'tsc' }), /requires branch/);
  assert.throws(() => buildLandAlert({ branch: 'land/x' }), /requires gate/);
});

test('sendLandAlert routes the built alert through the injected router', async () => {
  const seen = [];
  const res = await sendLandAlert({ branch: 'land/x', gate: 'tsc' }, { route: async (o) => { seen.push(o); return { action: 'digest' }; } });
  assert.deepEqual(res, { action: 'digest' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].conditionKey, 'land:land/x');
  assert.equal(seen[0].disposition, 'digest');
});

test('resolveLandAlert resolves exactly the branch condition', () => {
  const seen = [];
  resolveLandAlert('refs/heads/land/x', { resolve: (k) => { seen.push(k); return true; } });
  assert.deepEqual(seen, ['land:land/x']);
});

test('a missing-ref refusal for a verified landing does not reopen its alert', async () => {
  const sha = 'a'.repeat(40);
  const landing = 'b'.repeat(40);
  const rows = [{ branch: 'land/x', tip: sha, sha: landing }];
  const seen = [];
  const options = { route: async a => { seen.push(a); return { action: 'digest' }; }, landingRows: rows, isAncestor: s => s === landing };
  const refusal = { branch: 'land/x', gate: 'resolve', sha, detail: 'REFUSED: resolve: branch "land/x" is neither a local branch nor on origin' };
  assert.equal((await sendLandAlert(refusal, options)).action, 'already-landed');
  assert.equal(seen.length, 0);
  for (const change of [{ sha: 'c'.repeat(40) }, { branch: 'land/y' }, { gate: 'tests' }, { detail: 'other failure' }]) {
    await sendLandAlert({ ...refusal, ...change }, options);
  }
  await sendLandAlert(refusal, { ...options, isAncestor: () => false });
  assert.equal(seen.length, 5);
});

// RULE21: exercise the production receipt reader, not only injected rows.
const refusedTip = 'a'.repeat(40);
const landedSha = 'b'.repeat(40);
const receipt = { branch: 'land/x', tip: refusedTip, sha: landedSha };
const missingRef = {
  branch: 'refs/heads/land/x', gate: 'resolve', sha: refusedTip,
  detail: 'REFUSED: resolve: branch "land/x" is neither a local branch nor on origin (attempts 0)',
};

test('reads receipts from fetched main and checks the rebased SHA despite unrelated damaged rows', async (t) => {
  const calls = [];
  t.mock.method(childProcess, 'execFileSync', (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    if (args[0] === 'show') return `null\n{"partial":\n\n${JSON.stringify(receipt)}\n`;
    return '';
  });
  const result = await sendLandAlert(missingRef, { route: async () => assert.fail('duplicate must not reach the router') });
  assert.deepEqual(result, { action: 'already-landed' });
  const cwd = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
  assert.deepEqual(calls, [
    { command: 'git', args: ['show', 'origin/main:data/audit/landings.jsonl'], cwd },
    { command: 'git', args: ['merge-base', '--is-ancestor', landedSha, 'origin/main'], cwd },
  ]);
});

test('missing or unverified receipt evidence keeps the real refusal actionable', async (t) => {
  for (const [name, text, failsAt] of [
    ['unreadable receipt ledger', '', 'show'],
    ['empty receipt ledger', '', null],
    ['only damaged rows', 'null\n{"partial":\n', null],
    ['another branch', JSON.stringify({ ...receipt, branch: 'land/y' }), null],
    ['another tip', JSON.stringify({ ...receipt, tip: 'c'.repeat(40) }), null],
    ['missing landed SHA', JSON.stringify({ ...receipt, sha: null }), null],
    ['malformed landed SHA', JSON.stringify({ ...receipt, sha: 'not-a-commit' }), null],
    ['ancestry not proven', JSON.stringify(receipt), 'merge-base'],
  ]) {
    await t.test(name, async (t) => {
      t.mock.method(childProcess, 'execFileSync', (_command, args) => {
        if (args[0] === failsAt) throw new Error('Git could not prove this landing');
        return args[0] === 'show' ? text : '';
      });
      const seen = [];
      const result = await sendLandAlert(missingRef, { route: async alert => { seen.push(alert); return { action: 'digest' }; } });
      assert.deepEqual(result, { action: 'digest' });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].conditionKey, 'land:land/x');
    });
  }
});

test('unknown tips and superseded-tip refusals never consult landing receipts', async (t) => {
  const git = t.mock.method(childProcess, 'execFileSync', () => assert.fail('not a proven duplicate'));
  const seen = [];
  const changes = [
    { sha: '' }, { sha: 'a'.repeat(10) }, { sha: 'g'.repeat(40) },
    { gate: 'unit-tests' },
    { detail: 'REFUSED: resolve: land/x tip is cccccccccc (origin/land/x), not the verified tip aaaaaaaaaa: a newer push superseded this landing; nothing pushed' },
  ];
  for (const change of changes) {
    await sendLandAlert({ ...missingRef, ...change }, { route: async alert => { seen.push(alert); return { action: 'digest' }; } });
  }
  assert.equal(seen.length, changes.length);
  assert.equal(git.mock.callCount(), 0);
});

test('a red test on main carries the shared test id, so it joins the card another lane filed for it (BRO-9989)', () => {
  const { buildPreExistingAlert } = createRequire(import.meta.url)('./land-alert.js');
  const { testIdentity } = createRequire(import.meta.url)('./test-identity.js');
  const a = buildPreExistingAlert({ file: 'tests/unit/a.test.mjs', name: 'the rule holds [testCodeFailure]' });
  assert.equal(a.testId, testIdentity('tests/unit/a.test.mjs', 'the rule holds'));
  assert.equal(buildPreExistingAlert({ file: 'tests/unit/a.test.mjs' }).testId, undefined);
  // Two files with a same-named test must not share a title: fileCard falls back to the exact title.
  assert.notEqual(a.title, buildPreExistingAlert({ file: 'tests/unit/b.test.mjs', name: 'the rule holds [testCodeFailure]' }).title);
});
