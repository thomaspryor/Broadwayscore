// BRO-7894: a rebase restore onto a local with no contentVerification must carry the verdict's
// context (confidence, reasoning, verifiedAt, contentHash...) with the flags, never a bare
// {wrongProduction, wrongArticle, isFilmTv}. Shapes from review-texts commit 72f1367b633
// (the-kings-ransom-off-west-end-2026/plays-international--unknown.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { reconcileProtectedFields } = require('../../scripts/lib/restore-protected-fields.js');

const URL = 'https://playsinternational.org.uk/the-kings-ransom-donmar-warehouse/';
const fullCv = () => ({
  isValid: false, confidence: 'low', articleType: 'review', articleTypeConfidence: 'high', truncated: false, wrongArticle: false, wrongProduction: true, isFilmTv: false,
  issues: ['byline says in the West End'],
  reasoning: '[OVERRIDE: review within 5d of opening, likely correct production] West End staging',
  verifiedBy: 'llm:claude-haiku', reviewedVenue: 'the Donmar',
  verifiedAt: '2026-12-21T01:53:41.374Z', contentHash: '516ea52ad6606360989b5c9b9403954a',
});
const base = () => ({ showId: 'the-kings-ransom-off-west-end-2026', outletId: 'plays-international', criticName: 'Unknown', url: URL, fullText: 'poller body' });

test('local with no verdict gets the flags AND their context from remote (not a bare 3-flag verdict)', () => {
  const local = base();
  const remote = { ...base(), fullText: 'collector body', contentVerification: fullCv() };
  const r = reconcileProtectedFields(local, remote, base());
  assert.equal(r.modified, true);
  const cv = local.contentVerification;
  assert.equal(cv.wrongProduction, true);
  assert.equal(cv.confidence, 'low');
  assert.match(cv.reasoning, /OVERRIDE/);
  assert.equal(cv.verifiedAt, '2026-12-21T01:53:41.374Z');
  assert.equal(cv.contentHash, '516ea52ad6606360989b5c9b9403954a');
  assert.equal(cv.isValid, undefined, 'isValid never travels (judgedWrongPage would read it)');
  assert.equal(cv.articleType, 'review', 'articleType travels with confidence (downstream safeguards read it)');
  assert.notEqual(cv.issues, remote.contentVerification.issues, 'deep copy');
});

test('context comes from ours when only the pre-rebase HEAD had the verdict', () => {
  const local = base();
  const ours = { ...base(), contentVerification: fullCv() };
  reconcileProtectedFields(local, base(), ours);
  assert.equal(local.contentVerification.confidence, 'low');
});

test('a different url on the source brings back no stale context', () => {
  const local = base();
  const remote = { ...base(), url: 'https://example.com/old-url', contentVerification: fullCv() };
  reconcileProtectedFields(local, remote, base());
  const cv = local.contentVerification || {};
  assert.equal(cv.confidence, undefined);
  assert.equal(cv.verifiedAt, undefined);
});

test('local that already has its own verdict keeps it untouched', () => {
  const own = { wrongProduction: false, wrongArticle: false, isFilmTv: false, confidence: 'high', verifiedAt: '2026-12-22T00:00:00Z' };
  const local = { ...base(), contentVerification: { ...own } };
  reconcileProtectedFields(local, { ...base(), contentVerification: fullCv() }, base());
  assert.deepEqual(local.contentVerification, own);
});

test('an intentional top-level clear still wins: no flag and no context restored', () => {
  const local = { ...base(), wrongProduction: false, wrongProductionManualClear: true, humanReviewedWrongProduction: true };
  const remote = { ...base(), contentVerification: fullCv() };
  reconcileProtectedFields(local, remote, base());
  const cv = local.contentVerification || {};
  assert.notEqual(cv.wrongProduction, true);
  assert.equal(cv.reasoning, undefined);
});
