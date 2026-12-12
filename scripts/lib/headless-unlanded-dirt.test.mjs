import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { hasMeaningfulDirt } = createRequire(import.meta.url)('./headless-unlanded-detection.js');

test('BRO-8726: tool-written audit ledger alone is not unlanded work', () => {
  assert.equal(hasMeaningfulDirt(' M data/audit/linear-gate-bypass.jsonl\n'), false);
  assert.equal(hasMeaningfulDirt(''), false);
});
test('real edits still count as dirt', () => {
  assert.equal(hasMeaningfulDirt(' M data/audit/linear-gate-bypass.jsonl\n M scripts/foo.js\n'), true);
  assert.equal(hasMeaningfulDirt('?? data/audit/canary-2026-12-02.marker\n'), true);
  assert.equal(hasMeaningfulDirt(' M data/audit/sub/x.jsonl\n'), true);
});
