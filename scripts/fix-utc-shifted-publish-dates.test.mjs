import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { utcShiftCorrection } = require('./fix-utc-shifted-publish-dates');

test('stored = permalink + 1 day is corrected to the permalink date', () => {
  assert.equal(utcShiftCorrection({ publishDate: '2026-10-16', source: 'rss-discovery', url: 'https://nystagereview.com/2026/10/15/memoirs/' }), '2026-10-15');
  assert.equal(utcShiftCorrection({ publishDate: '2027-01-01', source: 'serp-discovery', url: 'https://x.com/2026/12/31/a/' }), '2026-12-31');
});
test('aggregator-supplied and legacy dates are left alone; so are plan-edited records', () => {
  const base = { publishDate: '2026-10-16', url: 'https://x.com/2026/10/15/a/' };
  assert.equal(utcShiftCorrection({ ...base, source: 'show-score' }), null);
  assert.equal(utcShiftCorrection({ ...base, source: 'dtli' }), null);
  assert.equal(utcShiftCorrection({ ...base }), null);
  assert.equal(utcShiftCorrection({ ...base, source: 'rss-discovery', approvedFixes: [{ fixId: 'bro-5499-c' }] }), null);
});
test('no change when equal, earlier, two days apart, undated, or without a permalink', () => {
  const u = 'https://x.com/2026/10/15/a/';
  for (const pd of ['2026-10-15', '2026-10-14', '2026-10-17', undefined]) assert.equal(utcShiftCorrection({ publishDate: pd, source: 'rss-discovery', url: u }), null);
  assert.equal(utcShiftCorrection({ publishDate: '2026-10-16', source: 'rss-discovery', url: 'https://x.com/reviews/a' }), null);
  assert.equal(utcShiftCorrection({ publishDate: '2026-10-16T01:00:00', source: 'rss-discovery', url: u }), null);
});
test('human-verified and locked records are left alone', () => {
  const u = 'https://x.com/2026/10/15/a/';
  assert.equal(utcShiftCorrection({ publishDate: '2026-10-16', source: 'rss-discovery', url: u, dateSource: 'human-page-verified' }), null);
  assert.equal(utcShiftCorrection({ publishDate: '2026-10-16', source: 'rss-discovery', url: u, _locked: true }), null);
});
test('BRO-7565: ingest-urls records on stageandcinema.com are corrected; other hosts from ingest-urls are left alone', () => {
  assert.equal(utcShiftCorrection({ publishDate: '2026-08-06', source: 'ingest-urls', url: 'https://stageandcinema.com/2026/08/05/a-midsummer/' }), '2026-08-05');
  assert.equal(utcShiftCorrection({ publishDate: '2026-08-06', source: 'ingest-urls', url: 'https://www.stageandcinema.com/2026/08/05/x/' }), '2026-08-05');
  assert.equal(utcShiftCorrection({ publishDate: '2026-08-06', source: 'ingest-urls', url: 'https://example.com/2026/08/05/x/' }), null);
  assert.equal(utcShiftCorrection({ publishDate: '2026-08-06', source: 'ingest-urls', url: 'https://notstageandcinema.com/2026/08/05/x/' }), null);
});

test('NPR permalinks hold the air date, so a later stored page date is not a UTC shift (BRO-7565)', () => {
  const rec = { publishDate: '2026-06-02', source: 'serp-discovery', dateSource: 'html-page', url: 'https://www.npr.org/2026/06/01/nx-s1-5825860/andre-de-shields-cats' };
  assert.equal(utcShiftCorrection(rec), null);
  assert.equal(utcShiftCorrection({ ...rec, url: 'https://x.com/2026/06/01/a/' }), '2026-06-01');
});
test('the NPR skip does not over-match look-alike hosts (BRO-7565)', () => {
  const rec = (url) => ({ publishDate: '2026-06-02', source: 'serp-discovery', url });
  assert.equal(utcShiftCorrection(rec('https://notnpr.org/2026/06/01/a/')), '2026-06-01');
  assert.equal(utcShiftCorrection(rec('https://npr.org.evil.com/2026/06/01/a/')), '2026-06-01');
  assert.equal(utcShiftCorrection(rec('https://apps.npr.org/2026/06/01/a/')), null);
});

test('BRO-9922: a day read off the page by the timezone-aware reader is the printed day, not a UTC shift', () => {
  const rec = { publishDate: '2019-09-27', source: 'bww-roundup', dateSource: 'html-page', firstSeenAt: '2026-12-26T03:00:00.000Z', url: 'https://www.x.com/2019/09/26/a/' };
  assert.equal(utcShiftCorrection(rec), null);
  assert.equal(utcShiftCorrection({ ...rec, dateSource: 'html-archive' }), null);
  assert.equal(utcShiftCorrection({ ...rec, firstSeenAt: '2026-10-01T03:00:00.000Z', textFetchedAt: '2026-12-26T03:00:00.000Z' }), '2019-09-26');
  assert.equal(utcShiftCorrection({ ...rec, firstSeenAt: undefined }), '2019-09-26');
  assert.equal(utcShiftCorrection({ ...rec, dateSource: undefined }), '2019-09-26');
});

test('BRO-9922: a review added from its link (url-ingest) used the same page reader, though it stores no date source', () => {
  const rec = { publishDate: '2025-06-28', source: 'submit-review-form', fetchMethod: 'url-ingest', firstSeenAt: '2026-12-29T05:12:15.393Z', url: 'https://www.x.com/2025/06/27/a/' };
  assert.equal(utcShiftCorrection(rec), null);
  assert.equal(utcShiftCorrection({ ...rec, firstSeenAt: '2026-10-01T03:00:00.000Z' }), '2025-06-27');
  assert.equal(utcShiftCorrection({ ...rec, fetchMethod: 'rss' }), '2025-06-27');
  assert.equal(utcShiftCorrection({ ...rec, dateSource: 'roundup-article' }), '2025-06-27');
});
