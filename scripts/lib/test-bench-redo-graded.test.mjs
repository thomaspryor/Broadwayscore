// LIVE-DATA-LANE: reads the tracked redo spend ledger and grades under data/audit/test-bench/.
// BRO-9819: at least one shadow redo graded beyond the first two, with total spend within the owner's $50 stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const read = (p) => fs.readFileSync(fileURLToPath(new URL(p, root)), 'utf8');

// The pacing script's own readers, so dedup (a recorded row beats its claim in any line order) and spend
// (a missing total counts as the per-run estimate) cannot drift from the gate.
const require = createRequire(import.meta.url);
const { DEFAULTS, latestRows, ledgerReading } = require('../test-bench-redo-pace.js');
const parsed = read('data/audit/test-bench/redo-ledger.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('at least three redos are graded, each with its grade file', () => {
  const graded = latestRows(parsed).filter((r) => r.status === 'graded');
  assert.ok(graded.length >= 3, `graded redos: ${graded.length}`);
  for (const r of graded) assert.ok(JSON.parse(read(r.grade)).checks.length > 0, r.grade);
});

test('total redo spend stays within the $50 stop', () => {
  const { spentUsd, unreadable } = ledgerReading(parsed, Date.now());
  assert.equal(unreadable, 0);
  assert.ok(spentUsd <= DEFAULTS.capUsd, `total $${spentUsd.toFixed(2)}`);
});
