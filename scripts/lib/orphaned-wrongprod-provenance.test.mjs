import './shows-json-empty-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { safeWriteReview } = require('./review-write-guard.js');
const { isOrphanedWrongProdProvenance: orphan } = require('./orphaned-wrongprod-provenance.js');

test('provenance with flag dropped is orphaned', () => {
  assert.equal(orphan({ wrongProductionDetectedBy: 'ingest-anticipatory-gate', tierReason: 'Wrong production' }), true);
  assert.equal(orphan({ wrongProductionDetail: 'x' }), true);
  assert.equal(orphan({ wrongProductionProvenance: 'url', wrongProduction: null }), true);
});
test('flag present (true) is fine', () => {
  assert.equal(orphan({ wrongProductionDetectedBy: 'a', wrongProduction: true }), false);
});
test('recorded clears are not orphans', () => {
  assert.equal(orphan({ wrongProductionDetectedBy: 'a', wrongProduction: false }), false);
  assert.equal(orphan({ wrongProductionDetectedBy: 'a', wrongProductionManualClear: true }), false);
  assert.equal(orphan({ wrongProductionDetectedBy: 'a', wrongProductionManualClear: 'false positive 2026-04-01' }), false);
});
test('other recorded clears are not orphans', () => {
  for (const c of [{ wrongProductionOverride: true }, { humanReviewedWrongProduction: false },
    { wrongProductionAutoCleared: 'rebuild: x' }, { wrongProductionAuditCleared: 'x' }]) {
    assert.equal(orphan({ wrongProductionDetectedBy: 'a', ...c }), false);
  }
});
test('files already excluded from scoring are not orphans', () => {
  for (const c of [{ duplicateOf: 'x/y.json' }, { isRoundupArticle: true }, { wrongShow: true }]) {
    assert.equal(orphan({ wrongProductionDetectedBy: 'a', ...c }), false);
  }
});
test('_wrongProductionDetectedBy counts as provenance', () => {
  assert.equal(orphan({ _wrongProductionDetectedBy: 'x' }), true);
});
test('no provenance / junk input is not an orphan', () => {
  assert.equal(orphan({ url: 'u' }), false);
  assert.equal(orphan({ wrongProductionDetectedBy: '' }), false);
  assert.equal(orphan(null), false);
});

// BRO-7575: three of the four cards were trails orphaned months earlier and hidden by another exclusion; the
// alarm only fired the day that exclusion cleared. Shapes below are the stored records just before that day.
const HIDDEN_CASES = {
  'cats-2016 northjersey (wrongShow hid it)': { _wrongProductionDetectedBy: 'cleanup-dedup-comprehensive', _wrongProductionReason: 'URL matches cats-1982 (year-based)', wrongShow: true },
  'jesus-christ-superstar whatsonstage (duplicateOf hid it)': { wrongProductionDetectedBy: 'ingest-anticipatory-gate', wrongProductionDetail: 'published 15d before openingDate', duplicateOf: 'whatsonstage--alex-wood.json' },
  'whoopi playbill (wrongShow hid it)': { wrongProductionDetectedBy: 'ingest-anticipatory-gate', wrongShow: true },
};
for (const [name, rec] of Object.entries(HIDDEN_CASES)) {
  test(`BRO-7575 hidden orphan is reported before it surfaces: ${name}`, () => {
    assert.equal(orphan(rec), false, 'not exposed yet');
    assert.equal(orphan(rec, { includeExcluded: true }), true);
  });
}
test('BRO-7575 includeExcluded still honours a standing flag and recorded clears', () => {
  for (const c of [{ wrongProduction: true }, { wrongProduction: false }, { wrongProductionAutoCleared: 'x' }]) {
    assert.equal(orphan({ wrongProductionDetectedBy: 'a', duplicateOf: 'b.json', ...c }, { includeExcluded: true }), false);
  }
});

test('BRO-7575 the corpus scan reports a hidden orphan', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7575-audit-'));
  try {
    fs.mkdirSync(path.join(root, 'cats-2016'));
    fs.writeFileSync(path.join(root, 'cats-2016', 'a--b.json'), JSON.stringify({ wrongProductionDetectedBy: 'x', duplicateOf: 'c.json' }));
    fs.writeFileSync(path.join(root, 'cats-2016', 'c--d.json'), JSON.stringify({ wrongProductionDetectedBy: 'x', wrongProduction: true }));
    assert.deepEqual(require('../audit-orphaned-wrongprod-provenance.js').scan(root).orphans, ['cats-2016/a--b.json']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// The save guard: a clear it honours takes the trail along, whoever left it behind.
const onDisk = (extra = {}) => ({
  showId: 'some-show-2026', outletId: 'the-stage', outlet: 'The Stage', criticName: 'A Critic', url: 'https://example.com/new-review',
  wrongProduction: true, wrongProductionDetectedBy: 'ingest-anticipatory-gate', wrongProductionDetail: 'published 15d before openingDate',
  wrongProductionDetectedAt: '2026-07-11T21:38:03.457Z', ...extra,
});
const cleared = { _urlChangedClear: { from: 'https://example.com/old', to: 'https://example.com/new-review', at: '2026-07-12T09:07:42.751Z', cleared: ['wrongProduction'] } };
function save(disk, next, opts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7575-save-'));
  try {
    const dir = path.join(root, 'some-show-2026');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'the-stage--a-critic.json');
    fs.writeFileSync(file, JSON.stringify(disk));
    safeWriteReview(file, next, opts);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const withoutFlag = (d) => { const n = { ...d, ...cleared }; delete n.wrongProduction; return n; };

for (const [name, extra] of [['a live file', {}], ['a file duplicateOf hides', { duplicateOf: 'the-stage--b-critic.json' }], ['a file wrongShow hides', { wrongShow: true }]]) {
  for (const merge of [true, false]) {
    test(`BRO-7575 a caller that clears the flag but forgets the trail leaves no orphan: ${name}, merge=${merge}`, () => {
      const out = save(onDisk(extra), withoutFlag(onDisk(extra)), { merge });
      assert.ok(out.wrongProduction == null, 'the clear must be honoured, or this test proves nothing');
      assert.equal(orphan(out, { includeExcluded: true }), false, JSON.stringify(out));
    });
  }
}
test('BRO-7575 a flag lost with no recorded reason is put back with its trail', () => {
  const next = onDisk();
  delete next.wrongProduction;
  const out = save(onDisk(), next);
  assert.equal(out.wrongProduction, true);
  assert.equal(out.wrongProductionDetectedBy, 'ingest-anticipatory-gate');
});
test('BRO-7575 a trail already orphaned on disk is left for the audit, never erased on a guess', () => {
  const disk = withoutFlag(onDisk());
  const out = save(disk, { ...disk, criticName: 'A Critic' });
  assert.equal(orphan(out), true);
});
test('BRO-7575 an approved flag the save guard puts back keeps its trail', () => {
  const approved = { approvedFixes: [{ fixId: 'bro-1', field: 'wrongProduction', oldValue: null, newValue: true, at: '2026-08-01T00:00:00.000Z' }] };
  const out = save(onDisk(approved), withoutFlag(onDisk(approved)));
  assert.equal(out.wrongProduction, true, 'the approved flag must be pinned, or this test proves nothing');
  assert.equal(out.wrongProductionDetectedBy, 'ingest-anticipatory-gate');
  assert.equal(out.wrongProductionDetail, 'published 15d before openingDate');
});
test('BRO-7575 a trail with any fresh value is kept whole for the audit', () => {
  const next = { ...withoutFlag(onDisk()), wrongProductionDetectedAt: '2026-12-31T00:00:00.000Z' };
  const out = save(onDisk(), next);
  assert.ok(out.wrongProduction == null);
  assert.equal(out.wrongProductionDetectedBy, 'ingest-anticipatory-gate');
  assert.equal(orphan(out), true);
});
test('BRO-7575 a trail field the record itself protects is kept', () => {
  const own = { protectedFields: ['wrongProductionDetectedBy'] };
  const out = save(onDisk(own), withoutFlag(onDisk(own)));
  assert.ok(out.wrongProduction == null);
  assert.equal(out.wrongProductionDetectedBy, 'ingest-anticipatory-gate');
  assert.equal(orphan(out), true);
});
test('BRO-7575 a caller that nulls part of the trail still leaves no orphan', () => {
  const out = save(onDisk(), { ...withoutFlag(onDisk()), wrongProductionDetectedBy: null });
  assert.equal(orphan(out, { includeExcluded: true }), false, JSON.stringify(out));
});
