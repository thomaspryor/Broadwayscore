import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { checkForDuplicate } = require('../../scripts/lib/deduplication');

const show = (title, extra = {}) => ({ title, slug: title.toLowerCase().replace(/[^a-z0-9]+/g, '-'), venue: 'Lyric Hammersmith', category: 'off-west-end', previewsStartDate: '2026-12-14', ...extra });
const typo = show('Liza Pulman And JoeStiloe: Hooray For Holly');
const correct = show('Liza Pulman And Joe Stilgoe: Hooray For Holly');
test('same run and subtitle catches a small typo in the credit list in both directions', () => {
  assert.equal(checkForDuplicate(typo, [correct], { creditTypoGuard: true }).isDuplicate, true);
  assert.equal(checkForDuplicate(correct, [typo], { creditTypoGuard: true }).isDuplicate, true);
  assert.equal(checkForDuplicate(typo, [correct]).isDuplicate, false);
});
test('different subtitles, dates and venues do not trigger the typo guard', () => {
  assert.equal(checkForDuplicate(show('Liza Pulman And Joe Stilgoe: Hooray For Jolly'), [typo], { creditTypoGuard: true }).isDuplicate, false);
  assert.equal(checkForDuplicate(show(correct.title, { previewsStartDate: '2027-12-14' }), [typo], { creditTypoGuard: true }).isDuplicate, false);
  assert.equal(checkForDuplicate(show(correct.title, { venue: 'A Different Theatre' }), [typo], { creditTypoGuard: true }).isDuplicate, false);
});
