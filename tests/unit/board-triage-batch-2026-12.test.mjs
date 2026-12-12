// BRO-8965: one-off board triage of the 198 stuck cards (owner chose Option A, 2026-12-08).
// Guards the decision ledger: every card has a real reason, no owner-question or
// money card was closed, and the ledger covers exactly the 198-card set.
// LIVE-DATA-LANE: reads the frozen BRO-8965 triage ledger in data/audit, not a fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILE = path.join(ROOT, 'data/audit/board-triage-batch-2026-12.jsonl');
const EXPECTED_COUNT = 198;
const ACTIONS = new Set(['close', 'done', 'routed', 'untouched']);
// Cards the triage rules forbid touching (sibling workers, the card itself, storage cards).
const PROTECTED = new Set(['BRO-8964', 'BRO-8966', 'BRO-8774', 'BRO-8965', 'BRO-4799']);

const rows = fs.readFileSync(FILE, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('every row has an id, category, known action and a 20+ char reason', () => {
  for (const r of rows) {
    assert.match(r.id, /^BRO-\d+$/, JSON.stringify(r));
    assert.ok(r.category, `${r.id} has no category`);
    assert.ok(ACTIONS.has(r.action), `${r.id} has unknown action ${r.action}`);
    assert.ok(typeof r.reason === 'string' && r.reason.trim().length >= 20, `${r.id} reason too short`);
  }
});

test('no owner-question or money card was closed', () => {
  const bad = rows.filter((r) => r.cls === 'owner-or-money' && r.action !== 'untouched');
  assert.deepEqual(bad.map((r) => r.id), []);
  assert.ok(rows.some((r) => r.cls === 'owner-or-money'), 'untouched-class rows must be marked');
});

test('protected cards were not touched', () => {
  const bad = rows.filter((r) => PROTECTED.has(r.id) && r.action !== 'untouched');
  assert.deepEqual(bad.map((r) => r.id), []);
});

test('ledger covers exactly the re-run set, one row per card', () => {
  const ids = new Set(rows.map((r) => r.id));
  assert.equal(ids.size, rows.length, 'duplicate rows');
  assert.equal(ids.size, EXPECTED_COUNT);
});

test('duplicate closes name a surviving card and routed cards name a lane', () => {
  for (const r of rows) {
    if (r.duplicateOf) {
      assert.match(r.duplicateOf, /^BRO-\d+$/);
      assert.ok(!rows.some((o) => o.id === r.duplicateOf && o.action === 'close'), `${r.id} points at a closed card`);
    }
    if (r.action === 'routed') assert.ok(r.lane, `${r.id} routed without a lane`);
  }
});
