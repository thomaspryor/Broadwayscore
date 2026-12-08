// BRO-8996: giant board cut 2026-12 (owner-approved, looser close rules).
// Guards the decision ledger: every row has a real reason, closes carry the
// "Giant cleanup 2026-12:" prefix, no owner-question or money card was closed
// (including every card BRO-8965 flagged that way), and protected cards and
// dated cards (BRO-8995's batch) were left alone.
// LIVE-DATA-LANE: reads the frozen BRO-8996 ledger in data/audit, not a fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const rows = read('data/audit/board-giant-batch-2026-12.jsonl');
const prevMoney = new Set(read('data/audit/board-triage-batch-2026-12.jsonl').filter((r) => r.cls === 'owner-or-money').map((r) => r.id));
const PROTECTED = new Set(['BRO-8774', 'BRO-8995', 'BRO-8996', 'BRO-8997', 'BRO-8998', 'BRO-4799']);
const ACTIONS = new Set(['close', 'untouched']);

test('every row has an id, category, known action and a 20+ char reason', () => {
  for (const r of rows) {
    assert.match(r.id, /^BRO-\d+$/, JSON.stringify(r));
    assert.ok(r.category, `${r.id} has no category`);
    assert.ok(ACTIONS.has(r.action), `${r.id} has unknown action ${r.action}`);
    assert.ok(typeof r.reason === 'string' && r.reason.trim().length >= 20, `${r.id} reason too short`);
  }
});

test('closes carry the cleanup prefix, a closed state and a batch number', () => {
  const closes = rows.filter((r) => r.action === 'close');
  assert.ok(closes.length > 0);
  for (const r of closes) {
    assert.ok(r.reason.startsWith('Giant cleanup 2026-12: '), `${r.id} missing prefix`);
    assert.ok(r.reason.length - 'Giant cleanup 2026-12: '.length >= 20, `${r.id} reason body too short`);
    assert.ok(['Canceled', 'Duplicate'].includes(r.state), `${r.id} bad state ${r.state}`);
    assert.ok(Number.isInteger(r.batch) && r.batch >= 1, `${r.id} has no batch`);
  }
});

test('no owner-question or money card was closed, including every BRO-8965 flag', () => {
  const bad = rows.filter((r) => (r.cls === 'owner-or-money' || prevMoney.has(r.id)) && r.action !== 'untouched');
  assert.deepEqual(bad.map((r) => r.id), []);
  assert.ok(rows.some((r) => r.cls === 'owner-or-money'), 'untouched-class rows must be marked');
});

test('protected and dated cards were not touched', () => {
  const bad = rows.filter((r) => (PROTECTED.has(r.id) || r.cls === 'dated' || r.cls === 'active') && r.action !== 'untouched');
  assert.deepEqual(bad.map((r) => r.id), []);
});

test('one row per card, and duplicate closes point at a card that stayed open', () => {
  const ids = new Set(rows.map((r) => r.id));
  assert.equal(ids.size, rows.length, 'duplicate rows');
  for (const r of rows.filter((x) => x.state === 'Duplicate')) {
    assert.match(r.duplicateOf || '', /^BRO-\d+$/, `${r.id} duplicate with no target`);
    const target = rows.find((o) => o.id === r.duplicateOf);
    assert.ok(target && target.action === 'untouched', `${r.id} points at a closed or unknown card`);
  }
});
