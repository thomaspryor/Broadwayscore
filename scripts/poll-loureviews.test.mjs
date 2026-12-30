// BRO-2926: permanent ingest refusals are told apart from "already exists"
// and remembered, so the LouReviews poller stops re-fetching them every cycle.
import './lib/shows-json-empty-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createOrMergeReviewFile } = require('./lib/review-file-writer');
const {
  REJECTIONS_FILENAME, isDurableSkip, isDurablyRejected, recordDurableRejection, bucketWriteResult,
} = require('./lib/ingest-rejection-cache');

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('the shared writer marks permanent refusals durable and others not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-2926-'));
  fs.mkdirSync(path.join(dir, 'hamilton-2015'));
  // unresolvable-redirect-url: a property of the url itself, permanent
  const redirect = createOrMergeReviewFile('hamilton-2015',
    { outletId: 'thestage', outlet: 'The Stage', criticName: 'Jane Doe', url: 'https://webcache.googleusercontent.com/search?q=cache:x', source: 'test', fields: {} },
    { reviewTextsDir: dir });
  assert.equal(redirect.action, 'skipped');
  assert.equal(redirect.reason, 'unresolvable-redirect-url');
  assert.equal(redirect.durable, true);
  // empty-unknown is an EXPECTED rejection but not permanent (an extractor can come back empty once)
  const empty = createOrMergeReviewFile('hamilton-2015',
    { outletId: 'thestage', outlet: 'The Stage', criticName: 'Unknown', url: null, source: 'test', fields: {} },
    { reviewTextsDir: dir });
  assert.match(empty.reason, /^empty-unknown/);
  assert.equal(empty.durable, false);
  // junk-outlet: BENIGN, not a refusal to remember
  const junk = createOrMergeReviewFile('hamilton-2015',
    { outletId: 'unknown', outlet: 'Unknown', criticName: 'Unknown', url: '', source: 'test', fields: {} },
    { reviewTextsDir: dir });
  assert.equal(junk.action, 'skipped');
  assert.equal(junk.durable, false);
});

test('only url/byline-intrinsic expected rejections are durable', () => {
  const { isDurableRejection } = require('./lib/ingest-skip-classify');
  for (const r of ['cross-market', 'tour-review', 'credited-person-as-critic: Jane Doe', 'listing-page-url: section page']) assert.equal(isDurableRejection(r), true, r);
  for (const r of ['unknown-show-id', 'onMerge-aborted', 'empty-unknown: no URL', 'blocklisted-url', 'no-changes', 'cross-show-url-owned:x']) assert.equal(isDurableRejection(r), false, r);
});

test('bucketWriteResult separates written, existing, durable and refused', () => {
  assert.equal(bucketWriteResult({ action: 'new' }), 'written');
  assert.equal(bucketWriteResult({ action: 'updated' }), 'written');
  assert.equal(bucketWriteResult({ action: 'skipped', reason: 'no-changes', durable: false }), 'existing');
  assert.equal(bucketWriteResult({ action: 'skipped', reason: 'cross-market', durable: true }), 'durable');
  assert.equal(bucketWriteResult({ action: 'skipped', reason: 'cross-show-url-owned:other-show', durable: false }), 'refused');
  assert.equal(bucketWriteResult({ action: 'skipped', reason: 'something-new', durable: false }), 'refused');
  assert.equal(isDurableSkip({ action: 'skipped', durable: true }), true);
  assert.equal(isDurableSkip({ action: 'new', durable: true }), false);
});

test('a recorded refusal is found again (tracking params ignored); dry runs write nothing', () => {
  const showDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-2926-show-'));
  const url = 'https://loureviews.blog/2026/05/some-review/';
  assert.equal(isDurablyRejected(showDir, url), false);
  assert.equal(recordDurableRejection(showDir, { url, outletId: 'loureviews', reason: 'cross-market', source: 'test' }, { dryRun: true }), false);
  assert.equal(fs.existsSync(path.join(showDir, REJECTIONS_FILENAME)), false);
  assert.equal(recordDurableRejection(showDir, { url, outletId: 'loureviews', reason: 'cross-market', source: 'test' }), true);
  assert.equal(isDurablyRejected(showDir, url + '?utm_source=x'), true);
  assert.equal(recordDurableRejection(showDir, { url, outletId: 'loureviews', reason: 'cross-market' }), false, 'no duplicate entry');
  const saved = JSON.parse(fs.readFileSync(path.join(showDir, REJECTIONS_FILENAME), 'utf8'));
  assert.equal(saved.urls.length, 1);
});

test('the rejection file is skipped by the rebuild (underscore prefix, like _blocklist.json)', () => {
  assert.ok(REJECTIONS_FILENAME.startsWith('_'));
  const rebuild = fs.readFileSync(path.join(HERE, 'rebuild-all-reviews.js'), 'utf8');
  assert.match(rebuild, /\.filter\(f => f\.endsWith\('\.json'\) && !f\.startsWith\('_'\)\)/);
});

test('poll-loureviews checks the rejection record before fetching and never files a refusal as existing', () => {
  const src = fs.readFileSync(path.join(HERE, 'poll-loureviews.js'), 'utf8');
  const check = src.indexOf('isDurablyRejected(showDir, p.link)');
  const fetch = src.indexOf('fetchPatiently(p.link, fetchHtml)');
  assert.ok(check > 0 && fetch > 0 && check < fetch, 'durable-rejection check must run before the fetch');
  assert.match(src, /bucketWriteResult\(result\)/);
  assert.match(src, /recordDurableRejection\(showDir/);
  const reextract = fs.readFileSync(path.join(HERE, 're-extract-aggregator-reviews.js'), 'utf8');
  assert.match(reextract, /bucketWriteResult\(result\)/);
});

test('a post the writer re-routed to a sibling show counts as on disk (BRO-5261)', () => {
  const { loureviewsUrlsOnDisk } = require('./lib/loureviews-match');
  const { normalizeUrl } = require('./lib/poller-blocklist');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lou-ondisk-'));
  fs.mkdirSync(path.join(root, 'x-west-end-2026'));
  fs.mkdirSync(path.join(root, 'x-broadway-2026'));
  fs.mkdirSync(path.join(root, '_pending'));
  fs.writeFileSync(path.join(root, 'x-west-end-2026', 'loureviews--louise-penn.json'),
    JSON.stringify({ url: 'http://loureviews.blog/2026/05/01/review-x/?utm_source=rss' }));
  fs.writeFileSync(path.join(root, 'x-west-end-2026', '_blocklist.json'), JSON.stringify({ urls: [] }));
  const urls = loureviewsUrlsOnDisk(root);
  assert.ok(urls.has(normalizeUrl('https://loureviews.blog/2026/05/01/review-x/')));
  assert.equal(urls.size, 1);
  assert.equal(loureviewsUrlsOnDisk(path.join(root, 'nope')).size, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a failed fetch is retried twice, a plain "no" is not, and Retry-After is honoured', async () => {
  const waits = [];
  const wait = async (ms) => { waits.push(ms); };
  const { fetchPatiently, httpError } = createRequire(import.meta.url)('./poll-loureviews.js');
  const refuse = (status, after) => { throw httpError(new Response('', { status, headers: after ? { 'retry-after': after } : {} })); };
  let n = 0;
  assert.deepEqual(await fetchPatiently('u', async () => (++n < 3 ? refuse(429) : [1]), wait), [1]);
  assert.deepEqual(waits.splice(0), [20000, 40000]);
  n = 0;
  await fetchPatiently('u', async () => (++n < 3 ? refuse(429, '7') : [1]), wait);
  assert.deepEqual(waits.splice(0), [7000, 7000]);
  n = 0;
  await assert.rejects(fetchPatiently('u', async () => { n++; refuse(503); }, wait), /HTTP 503/);
  assert.equal(n, 3);
  for (const status of [400, 404, 410]) {
    n = 0;
    await assert.rejects(fetchPatiently('u', async () => { n++; refuse(status); }, wait));
    assert.equal(n, 1);
  }
  assert.throws(() => refuse(429, '7'), { retryMs: 7000 });
  assert.throws(() => refuse(429, '3600'), { retryMs: 60000 });
  assert.throws(() => refuse(429), { retryMs: null });
});

test('new posts are read before the backlog, and the run stops before the job is killed', () => {
  const { newPostsFirst, outOfTime } = createRequire(import.meta.url)('./poll-loureviews.js');
  const now = Date.parse('2026-12-30T00:00:00');
  const posts = ['2012-01-01', '2020-01-01', '2026-12-01', '2026-12-29'].map((d) => ({ date: `${d}T09:00:00` }));
  assert.deepEqual(newPostsFirst(posts, now).map((p) => p.date.slice(0, 10)), ['2026-12-01', '2026-12-29', '2012-01-01', '2020-01-01']);
  assert.equal(outOfTime(0, 11 * 60000), false);
  assert.equal(outOfTime(0, 13 * 60000), true);
});

test('articles are fetched one at a time with a pause, retries and a time limit', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'poll-loureviews.js'), 'utf8');
  assert.match(src, /await sleep\(ARTICLE_GAP_MS\);\s*const html = await fetchPatiently\(p\.link, fetchHtml\)/);
  assert.match(src, /for \(const p of newPostsFirst\(posts\)\) \{[^}]*?if \(outOfTime\(startedAt\)\)/s);
});
