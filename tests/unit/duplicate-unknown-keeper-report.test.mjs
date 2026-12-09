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

test('BRO-9044: classify marks a mutual pair and a missing winner instead of calling them FLIPPABLE', () => {
  const rows = classify([
    { file: 'theatermania--zachary-stewart.json', data: named() },
    { file: 'theatermania--unknown.json', data: unknown({ duplicateOf: 'theatermania--zachary-stewart.json' }) },
    { file: 'ew--x-y.json', data: named({ duplicateOf: 'ew--unknown.json' }) },
  ]);
  assert.deepEqual(rows.map((r) => r.veto), ['mutual-pair', 'winner-missing']);
});

test('BRO-9044: explainFlipVeto returns the expected code for each guard, null only when flippable', () => {
  const cases = [
    [named(), unknown(), null],
    [named({ assignedScore: undefined }), unknown(), 'loser-unscored'],
    [named({ wrongShow: true }), unknown(), 'loser-flagged'],
    [named({ criticName: 'Staff' }), unknown(), 'loser-name-not-person'],
    [named(), unknown({ criticName: 'Jane Roe' }), 'winner-has-name'],
    [named({ fullText: 'short' }), unknown(), 'loser-body-short'],
  ];
  for (const [l, w, want] of cases) {
    const v = explainFlipVeto(l, w);
    assert.equal(shouldFlipDuplicateDirection(l, w), want === null);
    if (want !== 'loser-name-not-person') assert.equal(v, want);
    else assert.notEqual(v, null);
  }
});
