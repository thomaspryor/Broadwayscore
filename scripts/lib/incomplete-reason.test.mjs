import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// The text checks read show titles; three shows are enough here.
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([
  { id: 'eric-and-little-ern-west-end-2013', title: 'Eric and Little Ern' }, { id: 'home-west-end-2025', title: 'Home' }, { id: 'hamilton-2015', title: 'Hamilton' },
]));
const { classifyIncompleteReason, isManuallyVerifiedAfterFetch } = require('./incomplete-reason.js');

const base = {
  contentTier: 'truncated',
  url: 'https://example.com/review',
  fetchMethod: 'scrapingbee',
  textFetchedAt: '2026-09-05T12:54:52Z',
};
const garbage = { failureReason: 'garbage_content', garbageReason: 'cookie wall', failureCount: 2 };

test('unverified review is still classified (control)', () => {
  const r = classifyIncompleteReason({ ...base }, garbage);
  assert.equal(r.incompleteReason, 'scraper_garbage');
});

test('manual clear newer than fetch survives recompute (BRO-2890)', () => {
  const review = { ...base, manuallyVerified: true, manualVerifiedAt: '2026-09-05T15:00:00Z' };
  assert.equal(classifyIncompleteReason(review, garbage), null);
});

test('collector-written reason on a verified review is kept', () => {
  const review = { ...base, manuallyVerified: true, manualVerifiedAt: '2026-09-05T15:00:00Z',
    incompleteReason: 'non_review', incompleteDetail: 'human said so' };
  assert.deepEqual(classifyIncompleteReason(review, garbage),
    { incompleteReason: 'non_review', incompleteDetail: 'human said so' });
});

test('verification older than the latest fetch does not protect', () => {
  const review = { ...base, manuallyVerified: true, manualVerifiedAt: '2026-09-05T10:00:00Z' };
  assert.equal(classifyIncompleteReason(review, garbage).incompleteReason, 'scraper_garbage');
});

test('manuallyVerified without manualVerifiedAt does not protect', () => {
  assert.equal(isManuallyVerifiedAfterFetch({ ...base, manuallyVerified: true }), false);
});

test('url_content_mismatch still surfaces on a verified review', () => {
  const review = { ...base, manuallyVerified: true, manualVerifiedAt: '2026-09-05T15:00:00Z' };
  const r = classifyIncompleteReason(review, { failureReason: 'url_content_mismatch' });
  assert.equal(r.incompleteReason, 'url_content_mismatch');
});

test('real-world shape: manualClearAt + stale machine scraper_garbage is cleared', () => {
  const review = { ...base, textFetchedAt: '2026-08-02T16:03:00Z', manuallyVerified: true,
    manualClearAt: '2026-08-03T00:29:00Z', incompleteReason: 'scraper_garbage', incompleteDetail: 'x' };
  assert.equal(classifyIncompleteReason(review, garbage), null);
});

test('date-only manualVerificationDate on the fetch day protects', () => {
  const review = { ...base, textFetchedAt: '2026-09-09T05:12:00Z', manuallyVerified: true, manualVerificationDate: '2026-09-09' };
  assert.equal(classifyIncompleteReason(review, garbage), null);
});

test('missing textFetchedAt counts as older; unparseable timestamp does not protect', () => {
  assert.equal(isManuallyVerifiedAfterFetch({ manuallyVerified: true, manualVerifiedAt: '2026-09-05T15:00:00Z' }), true);
  assert.equal(isManuallyVerifiedAfterFetch({ manuallyVerified: true, manualVerifiedAt: 'garbage', textFetchedAt: '2026-09-05T15:00:00Z' }), false);
});

test('wrong-content flag on a verified review still yields wrong_content', () => {
  const review = { ...base, manuallyVerified: true, manualVerifiedAt: '2026-09-05T15:00:00Z', wrongProduction: true };
  assert.equal(classifyIncompleteReason(review, null).incompleteReason, 'wrong_content');
});

test('stale wrong_content with flags cleared is dropped on a verified review', () => {
  const review = { ...base, manuallyVerified: true, manualVerifiedAt: '2026-09-05T15:00:00Z', incompleteReason: 'wrong_content' };
  assert.equal(classifyIncompleteReason(review, null), null);
});

test('url_dead still surfaces on a verified review', () => {
  const review = { ...base, manuallyVerified: true, manualVerifiedAt: '2026-09-05T15:00:00Z' };
  const r = classifyIncompleteReason(review, { failureReason: 'url_dead_404', failureCount: 3 });
  assert.equal(r.incompleteReason, 'url_dead');
});

test('BRO-4317: a wrongShow flag cleared by wrongShowManualClear/Override is not wrong content', () => {
  assert.notEqual(classifyIncompleteReason({ ...base, wrongShow: true, wrongShowManualClear: true }, null)?.incompleteReason, 'wrong_content');
  assert.notEqual(classifyIncompleteReason({ ...base, wrongShow: true, wrongShowOverride: true }, null)?.incompleteReason, 'wrong_content');
  assert.equal(classifyIncompleteReason({ ...base, wrongShow: true }, null).incompleteReason, 'wrong_content');
  assert.equal(classifyIncompleteReason({ ...base, wrongShow: true, wrongShowManualClear: true, wrongProduction: true }, null).incompleteReason, 'wrong_content');
});

// BRO-5261 retro-review of BRO-2241: the collector re-derives the reason the
// way rebuild does, so a null classifier result removes a stale one.
const { applyIncompleteReason } = require('./incomplete-reason.js');

test('applyIncompleteReason sets a fresh reason', () => {
  const d = { ...base };
  const r = applyIncompleteReason(d, garbage);
  assert.equal(r.incompleteReason, 'scraper_garbage');
  assert.equal(d.incompleteReason, 'scraper_garbage');
  assert.equal(d.incompleteDetail, 'cookie wall');
});

test('applyIncompleteReason removes a stale reason when the classifier gives none', () => {
  // A manual verification newer than the fetch makes the classifier return null.
  const d = { ...base, manuallyVerified: true, manualVerifiedAt: '2026-09-06T00:00:00Z', incompleteReason: 'paywall', incompleteDetail: 'old' };
  assert.equal(applyIncompleteReason(d, null), null);
  assert.equal('incompleteReason' in d, false);
  assert.equal('incompleteDetail' in d, false);
});

test('applyIncompleteReason keeps a collector reason a manual verification preserves', () => {
  const d = { ...base, manuallyVerified: true, manualVerifiedAt: '2026-09-06T00:00:00Z', incompleteReason: 'non_review', incompleteDetail: 'x' };
  applyIncompleteReason(d, null);
  assert.equal(d.incompleteReason, 'non_review');
});

// BRO-9091: a url_content_mismatch logged BEFORE a later successful fetch must not re-stamp a complete review.
// Real case: maria-stuarda-off-broadway-2026/bachtrack--susan-stempleski.json (failed 15:36, fetched 22:22).
const mismatch = { failureReason: 'url_content_mismatch', lastFailedAt: '2026-12-09T15:36:54.255Z',
  mismatchReason: 'show mentioned 0× (below 1 threshold for 1049-char text, titleMatch=true)' };
const healed = { contentTier: 'complete', url: 'https://bachtrack.com/review-maria-stuarda',
  fetchMethod: 'url-ingest', textFetchedAt: '2026-12-09T22:22:10.572Z' };

test('mismatch older than the stored text does not stamp a complete review (BRO-9091)', () => {
  assert.equal(classifyIncompleteReason({ ...healed }, mismatch), null);
});

test('mismatch newer than the stored text still surfaces on a complete review (CDN misroute)', () => {
  const r = classifyIncompleteReason({ ...healed, textFetchedAt: '2026-12-08T10:00:00Z' }, mismatch);
  assert.equal(r.incompleteReason, 'url_content_mismatch');
});

test('missing timestamps keep the mismatch (ignore a ledger entry only on positive evidence)', () => {
  const { textFetchedAt, ...noFetch } = healed;
  assert.equal(classifyIncompleteReason(noFetch, mismatch).incompleteReason, 'url_content_mismatch');
  const { lastFailedAt, ...noFail } = mismatch;
  assert.equal(classifyIncompleteReason({ ...healed }, noFail).incompleteReason, 'url_content_mismatch');
});

// BRO-10319: Eric and Little Ern (The Stage, 2013): junk page logged 2026-10-29, good text fetched 2026-11-25.
const goodText = `${'Eric and Little Ern at the Vaudeville. This lovingly created tribute delivers a pitch perfect evening of theatre, and the cast and director keep the audience laughing on a bare stage. '.repeat(8)}`;
const oldJunk = { ...garbage, lastFailedAt: '2026-10-29T16:04:12Z' };
const refetched = { ...base, showId: 'eric-and-little-ern-west-end-2013', url: 'https://www.thestage.co.uk/reviews/eric-and-little-ern-review-at-vaudeville-theatre-london', textFetchedAt: '2026-11-25T10:24:27Z', publishDate: '2013-11-21', fullText: goodText };

test('a junk page logged before the good text on file no longer hides the review (BRO-10319)', () => {
  assert.notEqual(classifyIncompleteReason(refetched, oldJunk)?.incompleteReason, 'scraper_garbage');
});

test('the junk label stays when the text is older than the failure, short, or junk itself (BRO-10319)', () => {
  const label = (over, entry = oldJunk) => classifyIncompleteReason({ ...refetched, ...over }, entry)?.incompleteReason;
  assert.equal(label({ textFetchedAt: '2026-10-01T00:00:00Z' }), 'scraper_garbage');
  assert.equal(label({ textFetchedAt: undefined }), 'scraper_garbage');
  assert.equal(label({ fullText: 'A fine evening at the theatre.' }), 'scraper_garbage');
  assert.equal(label({ showId: undefined }), 'scraper_garbage'); // nothing to check the text against
  // a later fetch stored another show's article
  assert.equal(label({ fullText: 'Hamilton at the Victoria Palace is a dazzling musical, and Lin-Manuel Miranda gives the cast plenty to do on a revolving stage. '.repeat(8) }), 'scraper_garbage');
  // "Home" (2025) is not named by an article that only says "homes"
  assert.equal(label({ showId: 'home-west-end-2025', fullText: 'Hamilton at the Victoria Palace is a dazzling musical about homes and hopes, and the cast get plenty to do on a revolving stage. '.repeat(8) }), 'scraper_garbage');
  assert.equal(label({ fullText: `We use cookies to improve your experience. Please disable your ad blocker. ${'Accept all cookies and continue. '.repeat(40)}` }), 'scraper_garbage');
});
