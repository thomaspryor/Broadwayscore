import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { shouldRecordInvariantPass } = require('./digest-invariant-pass.js');

const cleanAutofix = { completed: true, violations: [], autofixOnly: true, manualDryRun: false, testSend: false, sent: false };
test('clean Mac handoff records a pass without a send', () => {
  assert.equal(shouldRecordInvariantPass(cleanAutofix), true);
});
test('a successful real send records a pass', () => {
  assert.equal(shouldRecordInvariantPass({ ...cleanAutofix, autofixOnly: false, sent: true }), true);
});
test('manual dry runs, test sends, incomplete checks, and violations never record a pass', () => {
  for (const change of [{ manualDryRun: true }, { testSend: true }, { completed: false }, { violations: ['bad'] }]) {
    assert.equal(shouldRecordInvariantPass({ ...cleanAutofix, ...change }), false);
    assert.equal(shouldRecordInvariantPass({ ...cleanAutofix, autofixOnly: false, sent: true, ...change }), false);
  }
});
test('a run that neither sends nor runs autofix does not record a pass', () => {
  assert.equal(shouldRecordInvariantPass({ ...cleanAutofix, autofixOnly: false }), false);
});
