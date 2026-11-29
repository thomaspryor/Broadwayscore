import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const E = require('../lib/handback-carry-evidence.js');
const R = require('../lib/codex-runner.js');
const at = '2026-11-30T00:00:00Z';
test('classifier: none, plain only, and carried (real outOfTimeBody output)', () => {
  assert.equal(E.verdict(E.classify([])).pass, false);
  const plain = R.outOfTimeBody({ attempt: 1, patch: '', outOfTime: 'the review', hardStopMinutes: 180 });
  const carried = R.outOfTimeBody({ attempt: 1, patch: 'diff --git a/x b/x\n', outOfTime: 'the review', hardStopMinutes: 180 });
  assert.equal(E.verdict(E.classify([{ createdAt: at, body: plain, issue: 'BRO-1' }])).pass, false);
  assert.equal(E.verdict(E.classify([{ createdAt: at, body: plain, issue: 'BRO-1' }, { createdAt: at, body: carried, issue: 'BRO-2' }])).pass, true);
  assert.equal(E.classify([{ createdAt: '2026-11-01T00:00:00Z', body: carried, issue: 'BRO-3' }]).total, 0); // pre-landing ignored
});
