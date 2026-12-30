// LIVE-DATA-LANE: reads the tracked redo spend ledger and grades under data/audit/test-bench/.
// BRO-10144: the last audited night (the-imaginary-invalid) was redone in shadow and graded, within the owner's $50 stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const read = (p) => fs.readFileSync(fileURLToPath(new URL(p, root)), 'utf8');
const { latestRows } = createRequire(import.meta.url)('../../scripts/test-bench-redo-pace.js');
const rows = latestRows(read('data/audit/test-bench/redo-ledger.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l)));

test('at least five redos are graded', () => {
  assert.ok(rows.filter((r) => r.status === 'graded').length >= 5);
});

test('the the-imaginary-invalid night has a graded redo with its grade file', () => {
  const r = rows.find((x) => x.show === 'the-imaginary-invalid-2026' && x.night === '2026-10-22' && x.status === 'graded');
  assert.ok(r, 'no graded redo row');
  const grade = JSON.parse(read(r.grade));
  assert.equal(grade.show, 'the-imaginary-invalid-2026');
  assert.ok(grade.checks.length > 0);
});
