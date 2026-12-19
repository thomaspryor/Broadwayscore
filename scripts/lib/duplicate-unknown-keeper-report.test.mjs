import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const { buildFlipActions } = require('./duplicate-unknown-keeper-report.js');
const { executeReviewFieldEditIn } = require('./review-field-edit.js');

const A = { score: 85, band: { floor: 71, ceiling: 90, fraction: 0.8 } };
const url = 'https://nyt.com/a';
const mkL = (o = {}) => ({ showId: 's', criticName: 'Jane Doe', outletId: 'nytimes', url, duplicateOf: 'nytimes--unknown.json', duplicateReason: 'url-collision', llmScore: A, assignedScore: 85, fullText: 'x'.repeat(3000), ...o });
const mkW = (o = {}) => ({ showId: 's', criticName: 'Unknown', outletId: 'nytimes', url, fullText: 'y'.repeat(3100), ...o });
const recsOf = (L, W) => [{ file: 'nytimes--jane-doe.json', data: L }, { file: 'nytimes--unknown.json', data: W }];

test('plan actions apply cleanly through the real executor and reverse the pointers', (t) => {
  const D = fs.mkdtempSync(path.join(os.tmpdir(), 'flip-'));
  t.after(() => fs.rmSync(D, { recursive: true, force: true }));
  fs.mkdirSync(path.join(D, 's'));
  const L = mkL(); const W = mkW();
  fs.writeFileSync(path.join(D, 's/nytimes--jane-doe.json'), JSON.stringify(L));
  fs.writeFileSync(path.join(D, 's/nytimes--unknown.json'), JSON.stringify(W));
  const acts = buildFlipActions('s', recsOf(L, W), 'BRO-1');
  assert.deepEqual(acts.map((x) => x.field), ['duplicateClearReason', 'duplicateOf', 'duplicateOf']);
  for (const a of acts) {
    const r = executeReviewFieldEditIn(D, a, { fixId: 'x', at: new Date().toISOString() });
    assert.ok(r && r.ok !== false && !r.err, `${a.file}:${a.field} ${JSON.stringify(r)}`);
  }
  const l = JSON.parse(fs.readFileSync(path.join(D, 's/nytimes--jane-doe.json'), 'utf8'));
  const w = JSON.parse(fs.readFileSync(path.join(D, 's/nytimes--unknown.json'), 'utf8'));
  assert.equal(l.duplicateOf ?? null, null);
  assert.equal(w.duplicateOf, 'nytimes--jane-doe.json');
});

test('pairs a field-edit plan cannot reverse are skipped', () => {
  assert.deepEqual(buildFlipActions('s', recsOf(mkL({ duplicateTextOf: 'other--x.json' }), mkW()), 'B'), []);
  assert.deepEqual(buildFlipActions('s', recsOf(mkL(), mkW({ url: 'https://nyt.com/b' })), 'B'), []);
  assert.deepEqual(buildFlipActions('s', [recsOf(mkL(), mkW())[1], { file: 'x--a.json', data: { criticName: 'A B' } }], 'B'), []);
});

test('two named files sharing one Unknown winner flip only the first', () => {
  const L2 = mkL({ criticName: 'Other Person' });
  const recs = [...recsOf(mkL(), mkW()), { file: 'nytimes--other-person.json', data: L2 }];
  const files = new Set(buildFlipActions('s', recs, 'B').map((a) => a.file));
  assert.equal(files.size, 2); // one named file + the winner, not both named files
});

test('BRO-9161: http/utm url variants and a text pointer at the twin are still reversible', () => {
  const acts = buildFlipActions('s', recsOf(mkL({ url: 'http://www.nyt.com/a?utm_source=x', duplicateTextOf: 'nytimes--unknown.json' }), mkW({ url: 'https://nyt.com/a' })), 'B');
  assert.ok(acts.some((a) => a.field === 'duplicateTextOf' && a.newValue === null && a.oldValue === 'nytimes--unknown.json'));
  assert.ok(acts.some((a) => a.field === 'duplicateOf' && a.file === 's/nytimes--unknown.json' && a.newValue === 'nytimes--jane-doe.json'));
});
