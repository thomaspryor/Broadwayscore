// BRO-10469: a recurrence root card's check only counts quiet days. A finished fix must still be closable the
// same day (verified PR-EVIDENCE), and a rejected PR claim must say so instead of showing only the red check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkLinearDoneTransition } = require('../../scripts/lib/linear-done-gate.js');

const CMD = 'node scripts/recurrence-detector.js --check-class missed-at-first-pass-theupcoming --quiet';
const close = (verification) => checkLinearDoneTransition({
  targetStateType: 'completed',
  description: `## Acceptance criteria\n\nVERIFY: ${CMD}`,
  commentText: 'PR-EVIDENCE: merged deployed checked (https://github.com/thomaspryor/Broadwayscore/commit/82b4b4c5b0a3df6575fe058f7bbc0665be23ca49)',
  verifyEvidence: () => verification,
  verifyCmdEvidence: () => ({ allowed: false, verdict: 'own-verify-failed', reason: 'FAIL: last case 23d ago, needs 28' }),
});

test('a verified PR-EVIDENCE line closes the card while the quiet-day check is still red', () => {
  const r = close({ verified: true, reason: 'on origin/main' });
  assert.equal(r.allowed, true);
  assert.equal(r.verdict, 'pr-merged-deployed-checked');
});

test('a rejected PR claim is named in the refusal next to the red check', () => {
  const why = 'commit 82b4b4c5 is on origin/main but does not mention BRO-9465';
  const r = close({ verified: null, reason: why });
  assert.equal(r.allowed, false);
  assert.equal(r.verdict, 'own-verify-failed');
  assert.match(r.reason, /needs 28/);
  assert.ok(r.reason.includes(why), r.reason);
  assert.match(r.reason, /whose message names this issue/);
});

test('a partial PR claim is named in the refusal next to the red check', () => {
  const r = checkLinearDoneTransition({
    targetStateType: 'completed',
    description: `## Acceptance criteria\n\nVERIFY: ${CMD}`,
    commentText: 'PR-EVIDENCE: merged deployed (https://github.com/thomaspryor/Broadwayscore/commit/82b4b4c5b0a3df6575fe058f7bbc0665be23ca49)',
    verifyCmdEvidence: () => ({ allowed: false, verdict: 'own-verify-failed', reason: 'FAIL: last case 23d ago, needs 28' }),
  });
  assert.equal(r.allowed, false);
  assert.match(r.reason, /needs 28/);
  assert.match(r.reason, /must say merged, deployed and checked/);
});
