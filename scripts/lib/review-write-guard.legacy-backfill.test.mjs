// BRO-9994: 332 wrongProduction clears written by two scripts carry no signature, so they
// read as a person's verdict and a correction plan was refused (An Act of God 2016 kept
// counting a review of the 2015 run). And once accepted, the flag did nothing: the same
// backfill had stamped humanReviewedWrongProduction:false and allowEarlyDate:true.
import './shows-json-empty-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const guard = require('./review-write-guard.js');
const { applyReviewFieldEdit } = require('./review-field-edit.js');
const { isEffectivelyWrongProductionOrShow } = require('./content-quality.js');
const { shouldSkipWrongProductionAudit } = require('./review-guards.js');
const { reconcileProtectedFields } = require('./restore-protected-fields.js');
const { handSteps } = require('./review-provenance.js');

// A real record's shape (an-act-of-god-2016/the-komisar-scoop--lucy-komisar.json), text dropped.
const legacy = () => ({
  showId: 'an-act-of-god-2016', outletId: 'the-komisar-scoop', criticName: 'Lucy Komisar',
  url: 'https://www.thekomisarscoop.com/2015/07/an-act-of-god/', publishDate: '2015-07-22',
  ingestSource: 'backfill-outlet-from-sitemap', ingestedAt: '2026-04-28T14:03:37.360Z',
  humanReviewedWrongProduction: false, humanReviewedWrongArticle: false,
  wrongProductionManualClear: true, wrongShowManualClear: true, wrongArticleManualClear: true,
  allowEarlyDate: true, allowLateDate: true,
  protectedFields: ['humanReviewedWrongProduction', 'wrongProductionManualClear', 'allowEarlyDate', 'ingestSource'],
});
const SWEEP_NOTE = '[2026-04-26 cleared stale wrongProduction — predicate + Sonnet (high-conf) confirmed real review of X — Notion 34e637c5-416f-811d]';
const flag = (record) => applyReviewFieldEdit(record, {
  type: 'review-field-edit', file: 'an-act-of-god-2016/the-komisar-scoop--lucy-komisar.json',
  field: 'wrongProduction', oldValue: record.wrongProduction ?? null, newValue: true, description: 'review of the 2015 run',
}, { folder: 'an-act-of-god-2016', file: 'the-komisar-scoop--lucy-komisar.json' });
const flagged = (record) => { const r = flag(record); assert.equal(r.ok, true, r.reason); return r.record; };

test('a legacy backfill record yields to a flag, and the flag takes effect', () => {
  const next = flagged(legacy());
  assert.equal(next.wrongProduction, true);
  assert.equal(isEffectivelyWrongProductionOrShow(next).effectivelyWrongProduction, true);
  assert.equal(shouldSkipWrongProductionAudit(next), false, 'the rebuild would force the flag back to false');
  assert.deepEqual(next._previousWrongProductionClear.companions, ['humanReviewedWrongProduction', 'allowEarlyDate']);
});

test('a signed backfill record written before the producer fix also ends up excluded', () => {
  const next = flagged({ ...legacy(), wrongProductionOverrideSetBy: 'backfill-outlet-from-sitemap.js' });
  assert.equal(isEffectivelyWrongProductionOrShow(next).effectivelyWrongProduction, true);
  assert.equal(shouldSkipWrongProductionAudit(next), false);
});

test('an unsigned clear carrying the sweep script\'s own note yields to a flag', () => {
  const next = flagged({ publishDate: '2015-07-22', wrongProductionManualClear: true, wrongProductionClearedNote: SWEEP_NOTE });
  assert.equal(isEffectivelyWrongProductionOrShow(next).effectivelyWrongProduction, true);
});

for (const [name, record] of Object.entries({
  'an unsigned clear with no script mark': { ...legacy(), ingestSource: undefined },
  'a person\'s setBy': { ...legacy(), wrongProductionOverrideSetBy: 'owner' },
  'a manual ingest over a signed backfill record': { ...legacy(), wrongProductionOverrideSetBy: 'backfill-outlet-from-sitemap.js', wrongProductionOverride: true, allowCrossMarket: true, nonReviewManualClear: true },
  'a hand-written note (the-history-boys-2006)': { ...legacy(), wrongProductionClearedNote: 'BRO-8673: audit flag wrong (review inside this production window)' },
  'a later manual ingest': { ...legacy(), ...require('./manual-review-fields.js').buildManualReviewFields({}) },
  'an approved clear plan': { ...legacy(), approvedFixes: [{ fixId: 'x', field: 'wrongProductionManualClear', newValue: true, at: '2026-12-01' }] },
  'a named reviewer': { ...legacy(), manualReviewedBy: 'owner' },
  'an approved early publication': { ...legacy(), humanReviewedEarlyPublish: true },
  'a human score': { ...legacy(), humanReviewScore: 80 },
  'a sweep note plus a manual ingest': { wrongProductionManualClear: true, wrongProductionOverride: true, wrongProductionClearedNote: SWEEP_NOTE },
})) {
  test(`still blocked: ${name}`, () => {
    const r = flag(record);
    assert.equal(r.ok, false);
    assert.match(r.reason, /human clear/);
  });
}

test('an approved date fix is not a clear verdict', () => {
  flagged({ ...legacy(), approvedFixes: [{ fixId: 'x', field: 'publishDate', newValue: '2015-07-22', at: '2026-12-01' }] });
});

test('the guarded write and the push restore both keep the retraction', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9994-'));
  try {
    const fp = path.join(dir, 'o--c.json');
    fs.writeFileSync(fp, JSON.stringify(legacy(), null, 2));
    const next = flagged(legacy());
    guard.safeWriteReview(fp, next);
    const after = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const pushed = structuredClone(after);
    reconcileProtectedFields(pushed, legacy(), legacy());
    for (const rec of [after, pushed]) {
      assert.equal(rec.wrongProduction, true);
      for (const f of ['wrongProductionManualClear', 'humanReviewedWrongProduction', 'allowEarlyDate']) assert.ok(rec[f] == null, f);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the retraction outlives the 7-day breadcrumb', () => {
  const aged = { ...flagged(legacy()), clearBreadcrumbRetractedAt: '2020-01-01' };
  for (const f of ['humanReviewedWrongProduction', 'allowEarlyDate']) {
    assert.equal(guard.isIntentionalClear(f, aged, legacy()), true, f);
    assert.equal(guard.isIntentionalClear(f, { ...aged, wrongProduction: false }, legacy()), false, `${f} once the flag is gone`);
  }
});

test('a stale copy that won a rebase is healed by the rebuild: approved flag + script clear', () => {
  const { humanFlagOutranksScriptClear } = require('./run-contamination.js');
  const stale = { ...legacy(), wrongProduction: true, approvedFixes: [{ fixId: 'x', field: 'wrongProduction', newValue: true, at: '2026-12-26T00:00:00Z' }] };
  assert.equal(humanFlagOutranksScriptClear(stale), true);
  guard.retractScriptWrongProductionClear(stale);
  assert.equal(isEffectivelyWrongProductionOrShow(stale).effectivelyWrongProduction, true);
  assert.equal(shouldSkipWrongProductionAudit(stale), false);
});

test('a sweep clear signed over a backfill record still yields, companions included', () => {
  const next = flagged({ ...legacy(), wrongProductionOverride: true, wrongProductionOverrideSetBy: 'clear-stale-wrong-production-flags.js', wrongProductionClearedNote: SWEEP_NOTE });
  assert.equal(shouldSkipWrongProductionAudit(next), false);
  assert.equal(isEffectivelyWrongProductionOrShow(next).effectivelyWrongProduction, true);
});

test('a second retraction keeps the first one\'s companion protection', () => {
  const again = { ...flagged(legacy()), wrongProductionManualClear: true, clearBreadcrumbRetractedAt: '2020-01-01' };
  guard.retractScriptWrongProductionClear(again);
  again.clearBreadcrumbRetractedAt = '2020-01-01';
  assert.equal(guard.isIntentionalClear('allowEarlyDate', again, legacy()), true);
});

test('losing the companions without a retraction is still treated as data loss', () => {
  const { allowEarlyDate, humanReviewedWrongProduction, ...bare } = legacy();
  assert.equal(guard.isIntentionalClear('allowEarlyDate', bare, legacy()), false);
  assert.equal(guard.isIntentionalClear('humanReviewedWrongProduction', bare, legacy()), false);
});

test('provenance agrees with the guard that these are not hand steps', () => {
  assert.equal(handSteps(legacy()).gating.includes('wrongProductionManualClear'), false);
  assert.equal(handSteps({ wrongProductionManualClear: true }).gating.includes('wrongProductionManualClear'), true);
});

// Class guard: "a person checked this" may only be written where a person is in the loop.
test('no pipeline script stamps humanReviewedWrong*: false', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const allowed = new Set(['lib/manual-review-fields.js']); // applied only when an operator vouches
  const files = ['', 'lib'].flatMap((d) => fs.readdirSync(path.join(root, d))
    .filter((f) => /\.(js|mjs|ts)$/.test(f) && !/\.test\./.test(f)).map((f) => path.join(d, f)));
  assert.ok(files.length > 500, 'scan found the scripts');
  const hits = files.filter((f) => !allowed.has(f)
    && /humanReviewedWrong(Production|Article|Show)['"]?\]?(\s*:|\s+=)\s*false\b/.test(
      fs.readFileSync(path.join(root, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')));
  assert.deepEqual(hits, []);
});

test('the sitemap backfill does not stamp allowEarlyDate, which would mute a later flag', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../backfill-outlet-from-sitemap.js'), 'utf8');
  assert.match(src, /wrongProductionManualClear: true/, 'still the stub writer');
  assert.doesNotMatch(src, /allowEarlyDate['"]?\s*[:=]/);
});
