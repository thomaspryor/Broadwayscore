// LIVE-DATA-LANE: reads the tracked redo spend ledger and grades under data/audit/test-bench/.
// BRO-10084: the other-desert-cities audited night was redone in shadow and graded, within the owner's $50 stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const read = (p) => fs.readFileSync(fileURLToPath(new URL(p, root)), 'utf8');
const { latestRows } = createRequire(import.meta.url)('../../scripts/test-bench-redo-pace.js');
const rows = latestRows(read('data/audit/test-bench/redo-ledger.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l)));

test('at least four redos are graded', () => {
  assert.ok(rows.filter((r) => r.status === 'graded').length >= 4);
});

test('the other-desert-cities night has a graded redo with its grade file', () => {
  const r = rows.find((x) => x.show === 'other-desert-cities-2026' && x.night === '2026-10-18' && x.status === 'graded');
  assert.ok(r, 'no graded redo row');
  const grade = JSON.parse(read(r.grade));
  assert.equal(grade.show, 'other-desert-cities-2026');
  assert.ok(grade.checks.length > 0);
});
