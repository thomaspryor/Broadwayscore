import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkLinearDoneTransition } = require('./linear-done-gate.js');
const { buildFrictionNotes, buildMissingShowNotes } = require('./friction-card-notes.js');

test('friction findings use their own resolution evidence in the Done gate', () => {
  const prior = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  try {
    const descriptions = [
      buildFrictionNotes({ type: 'email_gate', problem: 'Dismissals', suggested_approach: 'Investigate', acceptance_criteria: 'Improve conversion' }, '4fa87279'),
      buildMissingShowNotes({ search_term: 'Example', search_count: 5, canonical_title: 'Example', market: 'Broadway' }, '12345678'),
    ];
    const fixed = 'FRICTION-RESOLUTION: fixed: Conversion increased after the revised gate was deployed.';
    const falseAlarm = 'FRICTION-RESOLUTION: false-alarm: The recorded clicks were from automated monitoring traffic.';
    for (const description of descriptions) {
      const key = /^FRICTION-FINDING: ([a-f0-9]{32})$/m.exec(description)[1];
      const base = { targetStateType: 'completed', description,
        verifyCmdEvidence: () => ({ allowed: false, verdict: 'own-verify-unverifiable', reason: 'credential-withheld' }) };
      for (const evidence of [fixed, falseAlarm]) {
        const result = checkLinearDoneTransition({ ...base, commentText: evidence });
        assert.equal(result.allowed, true, result.reason);
        assert.equal(result.cmdExecution.verdict, 'friction-resolution-passed');
      }
      for (const comments of [[], ['FRICTION-RESOLUTION: fixed: done'], [fixed, 'FRICTION-RESOLUTION: unresolved: Still broken']]) {
        const result = checkLinearDoneTransition({ ...base, existingComments: comments });
        assert.equal(result.allowed, false);
        assert.equal(result.verdict, 'friction-resolution-missing');
        assert.match(result.reason, /record FRICTION-RESOLUTION/);
      }
      for (const invalid of [description.replace(`FRICTION-FINDING: ${key}`, `FRICTION-FINDING: ${'b'.repeat(32)}`), description.replace('Tags: friction,', 'Tags: other,')]) {
        const result = checkLinearDoneTransition({ ...base, description: invalid, commentText: fixed });
        assert.equal(result.allowed, false);
        assert.equal(result.verdict, 'friction-resolution-invalid-card');
      }
    }
  } finally {
    if (prior === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = prior;
  }
});
