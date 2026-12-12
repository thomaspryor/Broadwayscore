// BRO-8497 RECHECK-AFTER acceptance: reads LIVE Linear. Red until a post-landing out-of-time
// hand-back exists and carried the patch. "No evidence yet" is a non-pass by design.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const E = require('./lib/handback-carry-evidence.js');
const CHECKABLE_FROM = Date.parse('2026-12-02T00:00:00Z'); // RECHECK-AFTER
test('post-landing out-of-time hand-backs carry the patch (live Linear)', { skip: Date.now() < CHECKABLE_FROM && 'not checkable before the RECHECK-AFTER date' }, async () => {
  const r = E.classify(await E.fetchHandBacks());
  const v = E.verdict(r);
  console.log(`handback-carry: ${JSON.stringify(r)} -> ${v.pass ? 'PASS' : 'NOT PASS'}: ${v.why}`);
  assert.ok(v.pass, v.why);
});
