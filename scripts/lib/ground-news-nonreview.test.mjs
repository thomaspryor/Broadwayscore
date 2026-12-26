// BRO-9024: Ground News /article/ aggregator pages are never reviews, and a refetch must not re-open them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'high-school-musical-off-west-end-2026', title: 'High School Musical', venue: 'Test', status: 'open', openingDate: '2026-11-01' }]));
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const { createOrMergeReviewFile } = require('./review-file-writer.js');
const { listingPageUrlReason } = require('./non-review-url-patterns.js');
const {
  clearAutomatedTextRejectionOnRefetch, staleAutomatedTextVerdicts, voidRejectionOnBodyReplacement, isNonReviewUrlRecord,
} = require('./stale-automated-text-verdict.js');
const { shouldReleaseConsentLayerNonReview } = require('./consent-refetch.js');
const { isIncludableForRebuild } = require('./review-guards.js');

const BODY = 'Ground News summarises coverage of the production from several outlets. '.repeat(40);
// Shape of high-school-musical-off-west-end-2026/ground--unknown.json after four not_a_review verdicts.
const ground = (over = {}) => ({
  showId: 'high-school-musical-off-west-end-2026', outletId: 'ground', criticName: 'Unknown',
  url: 'https://ground.news/article/high-school-musical-review_abc123', fullText: BODY,
  textFetchedAt: '2026-11-26T10:00:00.000Z', rejectionReason: 'not_a_review', rejectedBy: 'ensemble-scoreability-check',
  rejectedAt: '2026-11-20T10:00:00.000Z', assignedScore: null, ...over,
});

test('ground.news /article/ urls are listing/aggregator pages, with or without www', () => {
  for (const u of ['https://ground.news/article/x_abc', 'https://www.ground.news/article/some-slug_1']) {
    assert.equal(listingPageUrlReason(u), 'news-aggregator-repost', u);
  }
  assert.equal(listingPageUrlReason('https://ground.news/interest/theatre'), null);
});

test('refetch does not clear a not_a_review verdict on a ground.news record', () => {
  const d = ground();
  assert.equal(clearAutomatedTextRejectionOnRefetch(d), false);
  assert.equal(d.rejectionReason, 'not_a_review');
  assert.equal(d.needsRescore, undefined);
});

test('the same verdict on a real review url still clears (the hold is url-scoped)', () => {
  const d = ground({ url: 'https://www.theguardian.com/stage/2026/nov/26/high-school-musical-review' });
  assert.equal(clearAutomatedTextRejectionOnRefetch(d), true);
  assert.equal(d.rejectionReason, null);
});

test('the daily stale-verdict backstop and body replacement leave it alone', () => {
  assert.deepEqual(staleAutomatedTextVerdicts(ground()), []);
  const d = ground();
  assert.equal(voidRejectionOnBodyReplacement(d), false);
  assert.equal(d.rejectionReason, 'not_a_review');
});

test('consent-layer refetch cannot release an aggregator record', () => {
  const d = ground({ isNonReview: true, isNonReviewReason: 'CV-promoted (not a review): aggregator', fullText: 'x'.repeat(800), contentVerification: { verdict: 'clear', articleType: 'review', articleTypeConfidence: 'high' } });
  assert.equal(shouldReleaseConsentLayerNonReview(d), false);
  // same record on a real outlet url IS releasable, so the assertion above exercises the new guard
  assert.equal(shouldReleaseConsentLayerNonReview({ ...d, url: 'https://www.theguardian.com/stage/2025/jan/01/aladdin-review' }), true);
});

test('a bare-host (homepage) url is not held; body replacement still parks a scored record on a listing url', () => {
  assert.equal(isNonReviewUrlRecord(ground({ url: 'https://www.nytimes.com/' })), false);
  const d = ground({ rejectedBy: undefined, rejectionReason: undefined, rejectedAt: undefined, assignedScore: 72, scoreSource: 'llm-v6', llmScore: 72 });
  assert.equal(voidRejectionOnBodyReplacement(d), true);
  assert.equal(d.assignedScore, null);
  assert.equal(d.staleTextVerdictScoreParked, true);
  // thin-text neutralizer also leaves the aggregator verdict alone
  const thin = ground({ fullText: 'short teaser' });
  assert.equal(require('./stale-automated-text-verdict.js').isThinTextNotAReview(thin), false);
});

test('a human-verified listingPageUrlManualClear lifts the hold', () => {
  assert.equal(isNonReviewUrlRecord(ground({ listingPageUrlManualClear: true })), false);
  assert.equal(clearAutomatedTextRejectionOnRefetch(ground({ listingPageUrlManualClear: true })), true);
});

test('a scored ground.news record is excluded from the rebuild even with a score', () => {
  const d = ground({ rejectionReason: null, rejectedBy: null, assignedScore: 72, contentTier: 'complete' });
  assert.equal(isIncludableForRebuild(d, { id: d.showId }, 'x/ground--unknown.json'), false);
});

test('ingest: the shared writer refuses to create a ground.news outlet record from the listing poller', (t) => {
  const reviewTextsDir = makeTmpDir(t, 'bro9024-');
  const warn = console.warn; console.warn = () => {};
  let r;
  try {
    r = createOrMergeReviewFile('high-school-musical-off-west-end-2026',
      { outlet: 'Ground News', criticName: 'Unknown', url: 'https://ground.news/article/high-school-musical-review_abc123', source: 'outlet-listing-poller', fields: {} },
      { dryRun: true, reviewTextsDir });
  } finally { console.warn = warn; }
  assert.equal(r.action, 'skipped');
  assert.match(r.reason, /news-aggregator-repost/);
});
