// RULE21: sibling evidence must honor human clears without reviving active exclusions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findExcerptOtherRun, findStoredExcerptOtherRun } = require('../../scripts/lib/excerpt-other-run');
const { storedPublishDateIndex, resetStoredPublishDateIndex } = require('../../scripts/lib/gap-ingest-policy');
const { otherRunHoldingUrl } = require('../../scripts/lib/other-run-url');
const quote = 'The ensemble builds a wonderfully playful world through precise movement and unexpectedly tender comic timing.';
const review = { outletId: 'ap', bwwExcerpt: quote };
const url = 'https://example.com/review';
const shows = [
  { id: 'fixture-2000', title: 'Fixture', openingDate: '2000-02-01', category: 'broadway' },
  { id: 'fixture-2020', title: 'Fixture', openingDate: '2020-02-01', category: 'broadway' },
];
const sibling = { outletId: 'ap', url, publishDate: '2020-02-02', fullText: quote };
const cases = [
  ['unflagged', {}, true],
  ['active wrong production', { wrongProduction: true }, false],
  ['active wrong show', { wrongShow: true }, false],
  ['production manual clear', { wrongProduction: true, wrongProductionManualClear: true }, true],
  ['production override', { wrongProduction: true, wrongProductionOverride: true }, true],
  ['production human verdict', { wrongProduction: true, humanReviewedWrongProduction: false }, true],
  ['show manual clear', { wrongShow: true, wrongShowManualClear: true }, true],
  ['show override', { wrongShow: true, wrongShowOverride: true }, true],
  ['production clear covers show', { wrongShow: true, wrongProductionManualClear: true }, true],
  ['production override covers show', { wrongShow: true, wrongProductionOverride: true }, true],
  ['human verdict covers show', { wrongShow: true, humanReviewedWrongProduction: false }, true],
  ['both flags cleared', { wrongShow: true, wrongProduction: true, wrongProductionManualClear: true }, true],
  ['show clear leaves production active', { wrongShow: true, wrongShowManualClear: true, wrongProduction: true }, false],
  ['false clear is not approval', { wrongProduction: true, wrongProductionManualClear: false }, false],
  ['string clear is not approval', { wrongShow: true, wrongShowManualClear: 'true' }, false],
];
function corpus(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sibling-cleared-'));
  t.after(() => {
    resetStoredPublishDateIndex();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  for (const show of shows) fs.mkdirSync(path.join(root, show.id));
  return root;
}
function put(root, showId, data) {
  fs.writeFileSync(path.join(root, showId, 'ap--fixture.json'), JSON.stringify(data));
}
function excerpt(flags) {
  return findExcerptOtherRun({ review, openingDate: shows[0].openingDate,
    siblings: [{ ...shows[1], reviews: [{ file: 'ap--fixture.json', data: { ...sibling, ...flags } }] }] });
}
for (const [name, flags, live] of cases) {
  test(`excerpt sibling: ${name}`, () => {
    assert.deepEqual(excerpt(flags), live ? { showId: shows[1].id, file: 'ap--fixture.json' } : null);
  });
  test(`existing listing: ${name}`, (t) => {
    const rootDir = corpus(t);
    put(rootDir, shows[0].id, { ...review, ...flags });
    put(rootDir, shows[1].id, sibling);
    const args = { showId: shows[0].id, review, rootDir, shows };
    assert.ok(findStoredExcerptOtherRun(args), 'without allowListedHere the sibling still proves the conflict');
    assert.equal(findStoredExcerptOtherRun({ ...args, allowListedHere: true }) === null, live);
  });
  test(`stored publication date: ${name}`, (t) => {
    const root = corpus(t);
    put(root, shows[1].id, { ...sibling, ...flags });
    assert.equal(storedPublishDateIndex(root, shows[1].id).get(url), live ? sibling.publishDate : undefined);
  });
  test(`sibling URL ownership: ${name}`, (t) => {
    const root = corpus(t);
    put(root, shows[1].id, { ...sibling, ...flags });
    assert.deepEqual(otherRunHoldingUrl({ showDir: path.join(root, shows[0].id), url, normalizeUrl: u => u }),
      live ? { runId: shows[1].id, filename: 'ap--fixture.json' } : null);
  });
}
test('a cleared wrong-run flag does not clear the independent roundup exclusion', (t) => {
  const flags = { wrongProduction: true, wrongProductionManualClear: true, isRoundupArticle: true };
  assert.equal(excerpt(flags), null);
  const root = corpus(t);
  put(root, shows[1].id, { ...sibling, ...flags });
  assert.equal(storedPublishDateIndex(root, shows[1].id).has(url), false);
});
test('pending stored dates also honor a clear', (t) => {
  const root = corpus(t);
  fs.mkdirSync(path.join(root, '_pending', shows[1].id), { recursive: true });
  put(path.join(root, '_pending'), shows[1].id, { ...sibling, wrongShow: true, wrongShowManualClear: true });
  assert.equal(storedPublishDateIndex(root, shows[1].id).get(url), sibling.publishDate);
});
