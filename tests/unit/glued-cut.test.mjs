import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { planGluedCut, sha12 } = require('../../scripts/lib/glued-cut');
const { runScriptAllowProblem } = require('../../scripts/lib/run-script-allowlist');

const other = 'Another made-up critic writes about a goose. ';
const own = 'Our invented critic describes the farm supper at length. '.repeat(12);
const record = { fullText: other + own, llmPullQuote: 'writes about a goose', textWordCount: 1 };

test('keeps only the text after the offset, queues a rescore, drops the other critic\'s quote', () => {
  const r = planGluedCut(record, other.length, sha12(record.fullText), '2027-01-01T00:00:00Z');
  assert.equal(r.ok, true);
  assert.equal(r.record.fullText, own);
  assert.equal(r.record.needsRescore, true);
  assert.equal(r.record.llmPullQuote, null);
  assert.equal(record.fullText, other + own);
  assert.equal(planGluedCut(r.record, other.length, sha12(record.fullText)).done, true);
});
test('refuses changed text, locked rows and offsets that leave too little', () => {
  assert.equal(planGluedCut(record, other.length, 'wrong').ok, false);
  assert.equal(planGluedCut({ ...record, _locked: true }, other.length, sha12(record.fullText)).ok, false);
  assert.equal(planGluedCut(record, record.fullText.length - 20, sha12(record.fullText)).ok, false);
});
test('a fix plan can run the script', () => {
  assert.equal(runScriptAllowProblem('trim-glued-sibling-text.js'), null);
});
