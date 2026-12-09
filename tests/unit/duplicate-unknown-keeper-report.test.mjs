import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { classify } = require('../../scripts/lib/duplicate-unknown-keeper-report.js');
const { explainFlipVeto, shouldFlipDuplicateDirection } = require('../../scripts/lib/duplicate-direction-heal.js');

const body = 'A review of the show. '.repeat(40);
const named = (extra = {}) => ({ criticName: 'Zachary Stewart', fullText: body, assignedScore: 80, duplicateOf: 'theatermania--unknown.json', ...extra });
const unknown = (extra = {}) => ({ criticName: 'Unknown', fullText: body + 'more', assignedScore: 85, ...extra });

test('BRO-9044: classify lists only named files stamped duplicateOf an --unknown sibling, with the veto reason', () => {
  const rows = classify([
    { file: 'theatermania--zachary-stewart.json', data: named() },
    { file: 'theatermania--unknown.json', data: unknown() },
    { file: 'variety--a-b.json', data: { criticName: 'A B', duplicateOf: 'variety--c-d.json', fullText: body } },
    { file: 'ew--x-y.json', data: named({ duplicateOf: 'ew--unknown.json', fullText: 'short' }) },
    { file: 'ew--unknown.json', data: unknown() },
  ]);
  assert.deepEqual(rows.map((r) => [r.file, r.veto]), [
    ['theatermania--zachary-stewart.json', 'FLIPPABLE'],
    ['ew--x-y.json', 'loser-body-short'],
  ]);
});

test('BRO-9044: shouldFlipDuplicateDirection is exactly explainFlipVeto === null (report and heal cannot disagree)', () => {
  const cases = [
    [named(), unknown()],
    [named({ assignedScore: undefined }), unknown()],
    [named({ wrongShow: true }), unknown()],
    [named({ criticName: 'Staff' }), unknown()],
    [named(), unknown({ criticName: 'Jane Roe' })],
  ];
  const seen = new Set();
  for (const [l, w] of cases) {
    const v = explainFlipVeto(l, w);
    seen.add(v);
    assert.equal(shouldFlipDuplicateDirection(l, w), v === null);
  }
  assert.ok(seen.has(null) && seen.has('loser-unscored') && seen.has('loser-flagged') && seen.has('winner-has-name'));
});
