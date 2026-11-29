// BRO-8426: the recurrence snapshot is written before the slow Linear apply so a CI
// timeout cannot leave it stale, but it must not advance the comment baseline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { earlySnapshot } = require('../recurrence-detector.js');
const src = readFileSync(new URL('../recurrence-detector.js', import.meta.url), 'utf8');

test('early snapshot keeps the previous instances as the comment baseline', () => {
  const snap = { generatedAt: 'new', classes: [{ key: 'a', instances: ['BRO-1', 'BRO-2'] }, { key: 'b', instances: ['BRO-9'] }] };
  const prev = { generatedAt: 'old', classes: [{ key: 'a', instances: ['BRO-1'] }] };
  const e = earlySnapshot(snap, prev);
  assert.equal(e.generatedAt, 'new');
  assert.deepEqual(e.classes[0].instances, ['BRO-1']);
  assert.deepEqual(e.classes[1].instances, ['BRO-9']);
  assert.deepEqual(snap.classes[0].instances, ['BRO-1', 'BRO-2'], 'input not mutated');
  assert.equal(earlySnapshot(snap, null).classes.length, 2);
});

test('apply branch writes the early snapshot before awaiting apply()', () => {
  const branch = src.slice(src.indexOf("if (has('--apply')) {"));
  const write = branch.indexOf('earlySnapshot(snap, prev)');
  const apply = branch.indexOf('await apply(snap');
  assert.ok(write > 0 && apply > 0 && write < apply);
});
