// LIVE-DATA-LANE: reads the tracked redo spend ledger and grades under data/audit/test-bench/.
// BRO-9819: at least one shadow redo graded beyond the first two, with total spend under the owner's $50 stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const read = (p) => fs.readFileSync(fileURLToPath(new URL(p, root)), 'utf8');

// Latest row per claim id wins: a "started" row is replaced by its recorded result.
const rows = [...new Map(read('data/audit/test-bench/redo-ledger.jsonl').split('\n')
  .filter(Boolean).map((l) => JSON.parse(l)).map((r) => [r.id, r])).values()];

test('at least three redos are graded, each with its grade file', () => {
  const graded = rows.filter((r) => r.status === 'graded');
  assert.ok(graded.length >= 3, `graded redos: ${graded.length}`);
  for (const r of graded) assert.ok(JSON.parse(read(r.grade)).checks.length > 0, r.grade);
});

test('total redo spend stays under the $50 stop', () => {
  const total = rows.reduce((sum, r) => sum + r.spendUsd.total, 0);
  assert.ok(total < 50, `total $${total.toFixed(2)}`);
});
