// LIVE-DATA-LANE: reads the committed audit sample under data/audit, which is data, not a code fixture
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// BRO-9533: shape of the hidden-review audit sample.
const f = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../data/audit/hidden-review-sample-2026-12.json');
const s = JSON.parse(fs.readFileSync(f, 'utf8'));

test('two groups of 30 rows', () => {
  assert.deepEqual(Object.keys(s.groups).sort(), ['noTextOrScoreSignal', 'unverifiableWebSearchRow']);
  for (const rows of Object.values(s.groups)) assert.equal(rows.length, 30);
});

test('every row has a known verdict, confidence, evidence text and evidence url (or none for NOT_A_REVIEW_FILE/no-url rows)', () => {
  for (const [g, rows] of Object.entries(s.groups)) {
    const seen = new Set();
    for (const r of rows) {
      const id = `${g}:${r.showId}/${r.file}`;
      assert.ok(s.verdicts.includes(r.verdict), `${id} verdict ${r.verdict}`);
      assert.ok(['high', 'med', 'low'].includes(r.confidence), `${id} confidence`);
      assert.ok(r.evidence && r.evidence.length > 10, `${id} evidence`);
      assert.ok(r.showId && r.file, `${id} ids`);
      if (r.url) assert.match(r.evidenceUrl, /^https?:\/\//, `${id} evidenceUrl`);
      assert.ok(!seen.has(id), `${id} duplicate`);
      seen.add(id);
    }
  }
});

test('_-prefixed files are tagged NOT_A_REVIEW_FILE', () => {
  for (const rows of Object.values(s.groups))
    for (const r of rows) assert.equal(r.file.startsWith('_'), r.verdict === 'NOT_A_REVIEW_FILE', r.file);
});
