const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { hasLoggedExclusion, hasErrorExclusion } = require('./rebuild-drop-explain');

// hells-kitchen-2024, 2026-12-21: 4 unflagged scored files skipped for logged reasons.
const byShow = { 'hells-kitchen-2024': { exclusions: [
  { file: 'chicagotribune--chris-jones.json', reason: 'skippedSyndicated' },
  { file: 'showbiz411--roger-friedman.json', reason: 'skippedCrossOutletDupe' },
  { file: 'theater-life--samuel-l-leiter.json', reason: 'skippedPreOpening' },
  { file: 'usatoday--david-oliver.json', reason: 'skippedNonReview' },
] } };

test("Hell's Kitchen skipped files count as explained by the run's log", () => {
  for (const e of byShow['hells-kitchen-2024'].exclusions) {
    assert.strictEqual(hasLoggedExclusion(byShow, 'hells-kitchen-2024', e.file), true, e.file);
  }
});
test('with no logged exclusions nothing is explained (guard reverted)', () => {
  assert.strictEqual(hasLoggedExclusion({}, 'hells-kitchen-2024', 'chicagotribune--chris-jones.json'), false);
});
test('error-driven reasons never explain a drop', () => {
  for (const reason of ['skippedProcessingError', 'skippedNoScore', 'skippedFingerprintDedupSwapped']) {
    const b = { s: { exclusions: [{ file: 'a.json', reason }] } };
    assert.strictEqual(hasLoggedExclusion(b, 's', 'a.json'), false, reason);
  }
});
test('unknown show or file is not explained', () => {
  assert.strictEqual(hasLoggedExclusion(byShow, 'nope', 'x.json'), false);
  assert.strictEqual(hasLoggedExclusion(byShow, 'hells-kitchen-2024', 'x.json'), false);
});
test('hasErrorExclusion flags crash/vanished-score files', () => {
  const b = { s: { exclusions: [{ file: 'a.json', reason: 'skippedProcessingError' }, { file: 'b.json', reason: 'skippedSyndicated' }] } };
  assert.strictEqual(hasErrorExclusion(b, 's', 'a.json'), true);
  assert.strictEqual(hasErrorExclusion(b, 's', 'b.json'), false);
});
test('the rebuild guard is wired through the lib (reverting the call fails this)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'rebuild-all-reviews.js'), 'utf8');
  assert.match(src, /let wouldBeExcluded = hasLoggedExclusion\(stats\.byShow, showId, f\)/);
  assert.match(src, /if \(hasErrorExclusion\(stats\.byShow, showId, f\)\) wouldBeExcluded = false/);
});
