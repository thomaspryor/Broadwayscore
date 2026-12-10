import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildFlipActions } = require('./duplicate-unknown-keeper-report.js');

const A = { score: 85, band: { floor: 71, ceiling: 90, fraction: 0.8 } };
const recs = [
  { file: 'nytimes--jane-doe.json', data: { criticName: 'Jane Doe', duplicateOf: 'nytimes--unknown.json', duplicateReason: 'url-collision', llmScore: A, fullText: 'x'.repeat(3000) } },
  { file: 'nytimes--unknown.json', data: { criticName: 'Unknown', fullText: 'x'.repeat(3100) } },
];

test('flippable pair becomes ordered field edits with real oldValues', () => {
  const a = buildFlipActions('s', recs, 'BRO-1');
  assert.deepEqual(a.map((x) => `${x.file}:${x.field}`), [
    's/nytimes--jane-doe.json:duplicateClearReason', 's/nytimes--jane-doe.json:duplicateOf',
    's/nytimes--jane-doe.json:duplicateReason', 's/nytimes--unknown.json:duplicateOf']);
  assert.equal(a[1].oldValue, 'nytimes--unknown.json');
  assert.equal(a[1].newValue, null);
  assert.equal(a[3].newValue, 'nytimes--jane-doe.json');
});

test('a pair already pointing the right way yields nothing', () => {
  assert.deepEqual(buildFlipActions('s', [recs[1], { file: 'x--a.json', data: { criticName: 'A B' } }], 'BRO-1'), []);
});
