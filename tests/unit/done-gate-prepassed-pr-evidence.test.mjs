// BRO-8879: a card filed with a VERIFY-PREPASSED marker must close on verified PR-EVIDENCE or a newer
// VERIFY, and when PR-EVIDENCE was cited but not accepted the refusal must say why (it used to tell the
// operator to cite PR-EVIDENCE again). Real checkLinearDoneTransition, stubbed verifiers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { checkLinearDoneTransition } = createRequire(import.meta.url)('../../scripts/lib/linear-done-gate.js');

const CMD = 'node --test tests/unit/some-card.test.mjs';
const description = `## Acceptance criteria\n\nVERIFY: ${CMD}\n\nVERIFY-PREPASSED: c5ea947bd421fe813426027b0d5362def5dcb54d \`${CMD}\` | filed after the fix landed\n`;
const PR = 'PR-EVIDENCE: merged deployed checked (https://github.com/thomaspryor/Broadwayscore/commit/c5ea947bd421fe813426027b0d5362def5dcb54d)';
const run = (extra) => checkLinearDoneTransition({
  targetStateType: 'completed', title: 'x', description, existingComments: [], commentText: '',
  verifyCmdEvidence: (cmd) => ({ allowed: true, verdict: 'verify-cmd-executed', cmd }),
  ...extra,
});

test('verified PR-EVIDENCE closes a prepassed card', () => {
  const r = run({ commentText: PR, verifyEvidence: () => ({ verified: true, reason: 'ok', checked: [] }) });
  assert.equal(r.allowed, true, JSON.stringify(r).slice(0, 300));
});

test('a newer, different VERIFY closes a prepassed card', () => {
  const r = run({ commentText: 'VERIFY: node --test tests/unit/other-new.test.mjs' });
  assert.equal(r.allowed, true, JSON.stringify(r).slice(0, 300));
  assert.notEqual(r.cmd, CMD);
});

test('the prepassed VERIFY alone is still refused', () => {
  const r = run({});
  assert.equal(r.allowed, false);
  assert.equal(r.verdict, 'verify-prepassed');
});

test('unaccepted PR-EVIDENCE: still refused, and the refusal names why the evidence failed', () => {
  const r = run({ commentText: PR, verifyEvidence: () => ({ verified: false, reason: 'commit c5ea947 does not name BRO-8877', checked: [] }) });
  assert.equal(r.allowed, false);
  assert.equal(r.verdict, 'verify-prepassed');
  assert.match(r.reason, /PR-EVIDENCE was cited but not accepted \(commit c5ea947 does not name BRO-8877\)/);
});
