import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const A = require('./llm-triage-audit.js');

test('local pending audits cannot change CI sampling priority', () => {
  const ts = '2026-11-01T00:00:00Z';
  const rows = ['BRO-1', 'BRO-2', 'BRO-3'].map(id => ({ id, ts, source: 'ci', verdict: 'keep' }));
  const options = { nowMs: Date.parse('2026-12-01T00:00:00Z'), n: 1 };
  const first = A.sampleNominations(rows, options)[0];
  const audit = [{ source: 'local', items: [{ id: first.id, nominatedTs: ts, judgment: 'pending' }] }];
  assert.equal(A.sampleNominations(rows, { ...options, tries: A.pendingTries(audit) })[0].id, first.id);
  audit[0].source = 'ci';
  assert.notEqual(A.sampleNominations(rows, { ...options, tries: A.pendingTries(audit) })[0].id, first.id);
});
