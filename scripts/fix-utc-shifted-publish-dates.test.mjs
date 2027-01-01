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

test('BRO-9922: every date read off the page counts, whichever script read it, and an older file is judged by when its date was read', () => {
  const rec = { publishDate: '2026-05-09', source: 'serp-discovery', dateSource: 'html-direct', url: 'https://www.x.com/nyc/2026/05/08/a' }; // the NY1 case: no firstSeenAt
  assert.equal(utcShiftCorrection(rec), null);
  for (const dateSource of ['html-paid', 'html-cookies', 'html-archive-org', 'page-guardian-api']) {
    assert.equal(utcShiftCorrection({ ...rec, dateSource, firstSeenAt: '2026-12-01T00:00:00.000Z' }), null, dateSource);
    assert.equal(utcShiftCorrection({ ...rec, dateSource, firstSeenAt: '2026-01-01T00:00:00.000Z', dateReadAt: '2026-12-29T00:00:00.000Z' }), null, `${dateSource} read later`);
    assert.equal(utcShiftCorrection({ ...rec, dateSource, firstSeenAt: '2026-01-01T00:00:00.000Z' }), '2026-05-08', `${dateSource} read before the fix`);
  }
  assert.equal(utcShiftCorrection({ ...rec, dateSource: 'text-regex' }), '2026-05-08');
});

test('BRO-9922: every script that stores a date read off a page also stores when it read it', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = new URL('.', import.meta.url).pathname;
  const writes = /^\s*\w+\.dateSource = (?:dateSource|source \|\| 'html-|htmlDateSourceFor\(|'(?:html|page)-)/;
  let sites = 0;
  for (const dir of [root, path.join(root, 'lib')]) for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!writes.test(line)) return;
      sites++;
      assert.match(lines[i + 1] || '', /\.dateReadAt = new Date\(\)\.toISOString\(\)/, `${f}:${i + 1} stores a page date without dateReadAt`);
    });
  }
  assert.ok(sites >= 6, `found ${sites} writers; the pattern has gone stale`);
});

test('BRO-9922: a day read by the discovery prefetch is stored with its source, and no script copies the bare day', async () => {
  const { prefetchDateFields, applyPrefetch } = require('./lib/discovery-prefetch.js');
  const pre = { publishDate: '2017-03-28', dateSource: 'html-page', dateReadAt: '2027-01-01T06:57:35.000Z' };
  // Latin History for Morons, Washington Post: the link says 03/27, the page prints March 28.
  const rec = { source: 'outlet-serp-discovery', url: 'https://www.washingtonpost.com/news/arts-and-entertainment/wp/2017/03/27/a/', firstSeenAt: '2027-01-01T06:57:35.638Z' };
  assert.equal(utcShiftCorrection({ ...rec, publishDate: pre.publishDate }), '2017-03-27', 'the bare day is the false alarm');
  assert.equal(utcShiftCorrection({ ...rec, ...prefetchDateFields(pre) }), null);
  assert.equal(utcShiftCorrection({ ...rec, ...applyPrefetch({ fields: {} }, pre).fields }), null);
  assert.deepEqual(prefetchDateFields({ publishDate: null }), {});

  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = new URL('.', import.meta.url).pathname;
  const users = [];
  for (const dir of [root, path.join(root, 'lib')]) for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    if (f === 'discovery-prefetch.js' || !/prefetchDiscoveredArticle\(/.test(src)) continue;
    users.push(f);
    assert.doesNotMatch(src, /\.publishDate = \w*(?:pre|prefetch)\w*\.publishDate/i, `${f} copies the prefetched day without its source: use prefetchDateFields`);
    assert.match(src, /prefetchDateFields|applyPrefetch/, `${f} uses the prefetch but not its date fields`);
  }
  assert.ok(users.length >= 3, `found ${users.length} users of the prefetch; the pattern has gone stale`);
});

test('BRO-9922: a gathered review merged into a dateless file keeps where its day was read, and a new link drops the old link\'s', async () => {
  const { mergeReviews } = require('./lib/review-normalization.js');
  const { applyUrlChangeInvariant } = require('./lib/url-change-invariant.js');
  const wapo = 'https://www.washingtonpost.com/news/arts-and-entertainment/wp/2017/03/27/a/';
  const read = { dateSource: 'html-page', dateReadAt: '2027-01-01T06:57:35.000Z' };
  const file = { showId: 'x-2017', outletId: 'washpost', criticName: 'Peter Marks', url: wapo, source: 'serp-discovery', firstSeenAt: '2026-01-01T00:00:00.000Z' };
  const merged = mergeReviews(file, { ...file, publishDate: '2017-03-28', ...read });
  assert.deepEqual([merged.publishDate, merged.dateSource, merged.dateReadAt], ['2017-03-28', read.dateSource, read.dateReadAt]);
  assert.equal(utcShiftCorrection(merged), null);
  // A later day with no source of its own must not inherit one.
  const bare = mergeReviews({ ...file, ...read }, { ...file, publishDate: '2017-03-28' });
  assert.equal(bare.publishDate, '2017-03-28');
  assert.equal(bare.dateSource, undefined);

  const old = { ...file, publishDate: '2017-03-28', ...read };
  const moved = (over) => { const m = { ...old, url: 'https://www.washingtonpost.com/theater/another-article/', ...over }; applyUrlChangeInvariant(old, m); return [m.publishDate, m.dateSource, m.dateReadAt]; };
  assert.deepEqual(moved({}), [undefined, undefined, undefined]);
  assert.deepEqual(moved({ publishDate: '2019-05-06' }), ['2019-05-06', undefined, undefined]);
  const fresh = { publishDate: '2019-05-06', dateSource: 'html-page', dateReadAt: '2027-01-01T09:00:00.000Z' };
  assert.deepEqual(moved(fresh), Object.values(fresh));
});
