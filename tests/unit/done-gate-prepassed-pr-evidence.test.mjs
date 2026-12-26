// BRO-8879: a card filed with a VERIFY-PREPASSED marker must close on verified PR-EVIDENCE or a newer
// VERIFY, and when PR-EVIDENCE was cited but not accepted the refusal must say why (it used to tell the
// operator to cite PR-EVIDENCE again). Real checkLinearDoneTransition, stubbed verifiers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
// The gate's module graph reads data/shows.json at load; point it at a fixture so this runs in the blocking batch.
process.on('exit', useShowsFixture([]));
const { checkLinearDoneTransition } = require('../../scripts/lib/linear-done-gate.js');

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

test('verified:null and an absent verifier result say the evidence could not be checked, still refused', () => {
  const a = run({ commentText: PR, verifyEvidence: () => ({ verified: null, reason: 'gh unavailable', checked: [] }) });
  assert.equal(a.allowed, false);
  assert.match(a.reason, /could not be checked \(gh unavailable\)/);
  const b = run({ commentText: PR, verifyEvidence: () => null });
  assert.equal(b.allowed, false);
  assert.match(b.reason, /could not be checked \(verifier returned nothing\)/);
});

test('no PR-EVIDENCE cited: no evidence sentence in the refusal; advisory mode downgrades to a warning', () => {
  assert.doesNotMatch(run({}).reason, /PR-EVIDENCE was cited/);
  const prev = process.env.VERIFY_PREPASS_DONE_GATE;
  process.env.VERIFY_PREPASS_DONE_GATE = 'advisory';
  try { assert.equal(run({}).allowed, true); } finally { if (prev === undefined) delete process.env.VERIFY_PREPASS_DONE_GATE; else process.env.VERIFY_PREPASS_DONE_GATE = prev; }
});
