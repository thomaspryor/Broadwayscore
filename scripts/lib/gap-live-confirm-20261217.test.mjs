// BRO-9514: live-use confirmation of BRO-9488/9489 against the committed 2026-12-17 nightly row.
// LIVE-DATA-LANE: reads data/audit/gap-recovery-nightly.jsonl, which bot commits append to
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { renderDigestLine } = require('./gap-recovery-nightly.js');

const FILE = new URL('../../data/audit/gap-recovery-nightly.jsonl', import.meta.url);
const rows = fs.existsSync(FILE)
  ? fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : [];
const idx = rows.findIndex((r) => r.runId === 'nightly-2026-12-17T0630-50476');
const skip = idx < 0 ? 'no 2026-12-17 nightly row committed' : false;

test('check 1: ran; probably_complete rose from 65 by the BRO-9489 parked rows', { skip }, () => {
  const row = rows[idx];
  assert.equal(row.status, 'ran');
  assert.equal(row.parked.probably_complete, 120);
  assert.ok(row.parked.probably_complete - 65 >= 50, 'rise ~+55 (59 newly parked, a few recovered/aged)');
});

test('check 2: digest line has the waiting clause; "not capacity" tail only without a cap', { skip }, () => {
  const row = rows[idx];
  const line = renderDigestLine(rows.slice(0, idx + 1), Date.parse(row.ts) + 3600e3);
  assert.match(line, /still open are waiting for a later try/);
  const capped = row.ceilingHit !== false || row.timeBudgetHit !== false || row.urlFindSliceSkipped !== 0;
  assert.equal(/not capacity/.test(line), !capped);
  // this row hit its time budget, so the tail must be absent
  assert.equal(row.timeBudgetHit, true);
  assert.doesNotMatch(line, /not capacity/);
});
