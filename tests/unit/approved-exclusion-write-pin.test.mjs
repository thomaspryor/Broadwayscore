// BRO-8953 class guard: "approved exclusion verdict silently undone" came back 3 times
// in 30 days (BRO-7209, BRO-8485, BRO-8888) because each writer had to opt in to the
// approval check. safeWriteReview now pins an approved, still-bound exclusion=true on
// every in-place write, so a writer that forgets (here: the exact mutation
// reverify-stale-cv-promoted.js made on present-laughter-2010 and sing-street) cannot
// undo it. Drives the real write guard over a temp corpus.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Temp shows.json (no show ids needed: the seeded folders are synthetic), never live data.
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-8953-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const { safeWriteReview } = require('../../scripts/lib/review-write-guard');
const { approvedFixBinding } = require('../../scripts/lib/approved-fix-flag');
const { PINNED_EXCLUSION_FIELDS } = require('../../scripts/lib/approved-fix-writer-guards');
const { classifyRecord } = require('../../scripts/lib/approved-fix-drift');

const body = 'Kevin Kline is a terrific comedian in this revival, and the staging sparkles throughout. '.repeat(20);
let n = 0;
function seed(field, extra = {}) {
  const showId = `pin-show-${++n}-2010`;
  const dir = path.join(ROOT, showId);
  fs.mkdirSync(dir, { recursive: true });
  const rec = {
    showId, outletId: 'li-herald', outlet: 'LI Herald', criticName: 'Elyse Trevers',
    url: `https://liherald.com/stories/present-laughter-${n}`, fullText: body,
    contentTier: 'invalid', contentTierReason: 'Wrong production',
    [field]: true, [`${field}Reason`]: 'approved by a person', ...extra,
  };
  rec.approvedFixes = [{ fixId: `fix-${n}`, field, at: '2026-11-30T03:19:46.535Z', newValue: true, boundTo: approvedFixBinding(rec) }];
  const file = path.join(dir, 'li-herald--elyse-trevers.json');
  fs.writeFileSync(file, JSON.stringify(rec, null, 2) + '\n');
  return file;
}
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const unexplained = (f) => classifyRecord('x/y.json', read(f)).filter((d) => !d.explained);

test('the reverify clear that hit present-laughter (BRO-8888) no longer undoes an approved wrongProduction', () => {
  const file = seed('wrongProduction');
  const rec = read(file);
  // What reverify-stale-cv-promoted.js wrote on 2026-12-06 (review-texts 86cb3dce689).
  delete rec.wrongProduction; delete rec.wrongProductionReason; delete rec.wrongShow;
  rec.contentTier = 'complete';
  rec.wrongProductionOverride = true;
  rec.wrongProductionOverrideReason = 'reverify-stale-cv-promoted.js: valid review';
  rec.wrongProductionOverrideSetBy = 'reverify-stale-cv-promoted.js';
  safeWriteReview(file, rec);
  const out = read(file);
  assert.equal(out.wrongProduction, true);
  assert.equal(out.wrongProductionReason, 'approved by a person');
  assert.ok(!out.wrongProductionOverride, 'the override the clearing write stamped must not ride along');
  assert.equal(out.contentTier, 'invalid');
  assert.deepEqual(unexplained(file), []);
});

for (const field of PINNED_EXCLUSION_FIELDS) {
  test(`${field}: a forced write that sets it false keeps the approved true`, () => {
    const file = seed(field);
    safeWriteReview(file, { ...read(file), [field]: false }, { force: true });
    assert.equal(read(file)[field], true);
    assert.deepEqual(unexplained(file), []);
  });
}

test('a newer approved stamp (the executor writing a new verdict) wins', () => {
  const file = seed('wrongShow');
  const rec = read(file);
  rec.wrongShow = false;
  rec.approvedFixes.push({ fixId: 'later', field: 'wrongShow', at: '2026-12-09T00:00:00Z', newValue: false });
  safeWriteReview(file, rec);
  assert.equal(read(file).wrongShow, false);
});

test('new content (a different body) is not covered by the old approval', () => {
  const file = seed('wrongShow');
  const rec = read(file);
  rec.fullText = 'An entirely different article about a different evening at the theatre. '.repeat(20);
  rec.wrongShow = false;
  safeWriteReview(file, rec);
  assert.equal(read(file).wrongShow, false);
});

test('stamps the writer dropped are written back, so a second clearing write is still pinned', () => {
  const file = seed('isNonReview');
  const strip = () => { const r = read(file); delete r.approvedFixes; r.isNonReview = false; return r; };
  const res = safeWriteReview(file, strip());
  assert.equal(res.pinnedApprovedExclusions?.[0]?.field, 'isNonReview', 'the return value reports the pin');
  assert.equal(read(file).approvedFixes.length, 1);
  safeWriteReview(file, strip());
  assert.equal(read(file).isNonReview, true);
});

test('a moved review (flag cleared at the move) is not re-flagged by its next write', () => {
  const file = seed('wrongProduction');
  const rec = { ...read(file), wrongProduction: false };
  const dest = path.join(ROOT, 'pin-dest-2009', path.basename(file));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  safeWriteReview(dest, rec);
  safeWriteReview(dest, { ...read(dest), textStatus: 'touched' });
  assert.equal(read(dest).wrongProduction, false);
});

test('an override added while the flag stays true is rolled back', () => {
  const file = seed('wrongProduction');
  safeWriteReview(file, { ...read(file), wrongProductionOverride: true, wrongProductionOverrideSetBy: 'some-heal.js' });
  const out = read(file);
  assert.equal(out.wrongProduction, true);
  assert.ok(!out.wrongProductionOverride);
  assert.ok(!out.wrongProductionOverrideSetBy);
});

test('a manual-clear exemption added by a writer is rolled back; an approved one stands', () => {
  const file = seed('wrongShow');
  safeWriteReview(file, { ...read(file), wrongShow: false, wrongShowManualClear: true });
  assert.equal(read(file).wrongShow, true);
  assert.ok(!read(file).wrongShowManualClear);

  const rec = read(file);
  rec.wrongShowManualClear = true;
  rec.approvedFixes.push({ fixId: 'mc', field: 'wrongShowManualClear', at: '2026-12-09T00:00:00Z', newValue: true });
  safeWriteReview(file, rec);
  assert.equal(read(file).wrongShowManualClear, true);
  assert.deepEqual(unexplained(file), []);
});

test('an existing override from before the clear is left alone', () => {
  const file = seed('wrongProduction', { wrongProductionOverride: true });
  safeWriteReview(file, { ...read(file), wrongProduction: false });
  const out = read(file);
  assert.equal(out.wrongProduction, true);
  assert.equal(out.wrongProductionOverride, true);
});

test('reverify all-or-none: an approved isNonReview holds the wrongProduction clear too (and vice versa)', () => {
  const { approvalHolds } = require('../../scripts/lib/wrong-production-clear');
  const both = { clearWrong: true, wrongShowOnly: false, clearNonReview: true };
  const rec = { url: 'https://x.org/r', fullText: body, wrongProduction: true, isNonReview: true };
  rec.approvedFixes = [{ field: 'isNonReview', newValue: true, at: '2026-12-01T00:00:00Z', boundTo: approvedFixBinding(rec) }];
  assert.deepEqual(approvalHolds(rec, both), { wrongHeld: false, nonReviewHeld: true, clearWrong: false, clearNonReview: false });
  rec.approvedFixes = [{ field: 'wrongProduction', newValue: true, at: '2026-12-01T00:00:00Z', boundTo: approvedFixBinding(rec) }];
  assert.deepEqual(approvalHolds(rec, both), { wrongHeld: true, nonReviewHeld: false, clearWrong: false, clearNonReview: false });
  rec.approvedFixes = [];
  assert.deepEqual(approvalHolds(rec, both), { wrongHeld: false, nonReviewHeld: false, clearWrong: true, clearNonReview: true });
});

test('a pinned roundup keeps its roundupArticleReason', () => {
  const file = seed('isRoundupArticle', { roundupArticleReason: 'approved roundup' });
  const rec = read(file);
  rec.isRoundupArticle = false; delete rec.roundupArticleReason;
  safeWriteReview(file, rec, { force: true });
  assert.equal(read(file).roundupArticleReason, 'approved roundup');
});
