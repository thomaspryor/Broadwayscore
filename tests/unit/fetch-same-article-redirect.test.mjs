// LIVE-DATA-LANE: runs the real review writer, which reads data/critic-registry.json and data/retired-show-ids.json (bot-committed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'redirect-show', title: 'Redirect Show' }, { id: 'other-show', title: 'Other Show' }]));
const { verifyFetchedUrl, isHomePageLanding } = require('../../scripts/lib/scraper.js');
const page = url => `<title>Article</title><link rel="canonical" href="${url}">`;

test('verified article moves preserve identity and reject other pages', () => {
  const cases = [
    ['https://www.broadwayworld.com/article/Review-X-20261201', 'https://www.broadwayworld.com/los-angeles/article/Review-X-20261201', true],
    ['https://www.broadwayworld.com/article/Review-X-20261201', 'https://www.broadwayworld.com/los-angeles/article/Review-Y-20261201', false],
    ['https://paloaltoonline.com/2026/12/01/a-review/', 'https://almanacnews.com/2026/12/01/a-review/', true],
    ['https://paloaltoonline.com/2026/12/01/a-review/', 'https://almanacnews.com/', false],
    ['https://itsnotaboutme.tv/news/?p=123', 'https://itsnotaboutme.tv/news/review/', true, 'https://itsnotaboutme.tv/news/review/'],
    ['https://itsnotaboutme.tv/news/?p=123', 'https://itsnotaboutme.tv/news/other/', true],
    ['https://www.theatermirror.net/?p=11511', 'https://www.theatermirror.net/review-example/', true],
    ['https://www.theatermirror.net/?p=11511', 'https://www.theatermirror.net/', false],
    ['https://itsnotaboutme.tv/news/?p=123', 'https://itsnotaboutme.tv/news/review/', false, 'https://itsnotaboutme.tv/news/other/'],
    ['https://itsnotaboutme.tv/news/?p=123', 'https://itsnotaboutme.tv/news/review/?p=456', false],
    ['https://itsnotaboutme.tv/news/?p=123', 'https://itsnotaboutme.tv/', false, 'https://itsnotaboutme.tv/'],
    ['https://itsnotaboutme.tv/news/?p=123', 'https://itsnotaboutme.tv/news/', false, 'https://itsnotaboutme.tv/news/'],
  ];
  for (const [requested, actual, expected, finalUrl] of cases) assert.equal(verifyFetchedUrl(page(actual), requested, finalUrl).verified, expected, `${requested} -> ${actual}`);
  assert.equal(verifyFetchedUrl('<title>Article</title>', 'https://itsnotaboutme.tv/news/?p=123').verified, true);
  assert.equal(verifyFetchedUrl('<title>Article</title>', 'https://www.londontheatrereviews.co.uk/post.cfm?p=28533').verified, true);
  assert.equal(verifyFetchedUrl(page('https://itsnotaboutme.tv/news/?p=123'), 'https://itsnotaboutme.tv/news/?p=123').verified, true);
  assert.equal(verifyFetchedUrl(page('https://itsnotaboutme.tv/news/?p=456'), 'https://itsnotaboutme.tv/news/?p=123').verified, false);
  assert.equal(verifyFetchedUrl('<title>Article</title>', 'https://itsnotaboutme.tv/news/?p=123', 'https://itsnotaboutme.tv/news/review/').resolvedUrl, 'https://itsnotaboutme.tv/news/review/');
});

test('?p=N: live page shapes seen 2026-12-31', () => {
  const v = (canonical, requested, finalUrl) => verifyFetchedUrl(page(canonical), requested, finalUrl);
  // nystagereview.com redirects to the permalink but keeps ?p=N as its canonical: right page, new address from finalUrl.
  const nysr = 'https://nystagereview.com/?p=16192';
  const nysrFinal = 'https://nystagereview.com/2022/10/06/1776-founding-fathers/';
  assert.equal(v(nysr, nysr).verified, true);
  assert.equal(v(nysr, nysr, nysrFinal).resolvedUrl, nysrFinal);
  // metroweekly.com serves the post at ?p=N without redirecting and names the permalink as canonical.
  const mw = 'https://metroweekly.com/?p=207954';
  const mwPerma = 'https://www.metroweekly.com/2022/03/editors-pick-rent/';
  assert.equal(v(mwPerma, mw, mw).resolvedUrl, mwPerma);
  // A Wayback snapshot of a ?p=N link: the provider reports the archive.org address.
  const snap = `https://web.archive.org/web/20260101000000id_/${mw}`;
  assert.equal(v(mwPerma, snap, snap).verified, true);
  assert.equal(verifyFetchedUrl('<title>Article</title>', snap, snap).verified, true);
  // offoffonline.com answers a dead ?p=N with its home page, at 200.
  assert.equal(v('https://www.offoffonline.com', 'http://offoffonline.com/?p=19209', 'https://www.offoffonline.com/?p=19209').verified, false);
  assert.equal(v('/', 'https://starwatchbyline.com/?p=15756').verified, false);
  // Escaped ampersand in a custom post type's canonical; a registered alias domain; an article slug that is only paginated.
  assert.equal(v('https://nystagereview.com/?post_type=review&#038;p=5', 'https://nystagereview.com/?post_type=review&p=5').verified, true);
  assert.equal(v('https://hollywoodtimes.net/a-number-review/', 'https://thehollywoodtimes.today/?p=5').resolvedUrl, 'https://hollywoodtimes.net/a-number-review/');
  assert.equal(v('https://hollywoodtimes.net/', 'https://thehollywoodtimes.today/?p=5').verified, false);
  assert.equal(v('https://example.com/reviews/bat-boy', 'https://example.com/reviews/bat-boy?p=1').verified, true);
  assert.equal(v('https://elsewhere.com/review/', 'https://nystagereview.com/?p=1').verified, false);
});

test('BroadwayWorld and re-filed sections: same slug only, new address reported', () => {
  const bare = 'https://www.broadwayworld.com/article/Review-X-20261201';
  const city = 'https://www.broadwayworld.com/los-angeles/article/Review-X-20261201';
  assert.equal(verifyFetchedUrl(page(city), bare).resolvedUrl, city);
  assert.equal(verifyFetchedUrl(page(bare), city).resolvedUrl, bare);
  assert.equal(verifyFetchedUrl(page('https://www.broadwayworld.com/los-angeles/'), bare).verified, false);
  assert.equal(verifyFetchedUrl(page(bare), bare).resolvedUrl, undefined);
  const paper = 'https://www.paloaltoonline.com/ae/2026/07/15/review-x/';
  assert.equal(verifyFetchedUrl(page('https://www.almanacnews.com/ae/2026/07/15/review-x/'), paper).resolvedUrl, 'https://www.almanacnews.com/ae/2026/07/15/review-x/');
  assert.equal(verifyFetchedUrl(page('https://www.almanacnews.com/ae/2026/07/15/review-y/'), paper).verified, false);
  assert.equal(verifyFetchedUrl(page('https://www.paloaltoonline.com/ae/2026/07/15/review-x-extended/'), paper).reason, 'suffix_redirect');
  assert.equal(verifyFetchedUrl(page('https://culturesauce.com/archduke-off-broadway-review/'), 'https://culturesauce.com/2025/11/12/archduke-off-broadway-review/').verified, true);
  assert.equal(verifyFetchedUrl(page('https://culturesauce.com/other-review/'), 'https://culturesauce.com/2025/11/12/archduke-off-broadway-review/').verified, false);
});

test('an alias domain does not make its home page the article', () => {
  const old = 'https://thehollywoodtimes.today/a-number-confronts-identity/';
  assert.equal(verifyFetchedUrl(page('https://hollywoodtimes.net/'), old).verified, false);
  assert.equal(verifyFetchedUrl(page('https://hollywoodtimes.net/a-number-confronts-identity/'), old).verified, true);
  // The collector's browser landing check uses the same rule.
  assert.equal(isHomePageLanding(old, 'https://hollywoodtimes.net/'), true);
  assert.equal(isHomePageLanding(old, 'https://hollywoodtimes.net/a-number-confronts-identity/'), false);
  assert.equal(isHomePageLanding('https://hollywoodtimes.net/', 'https://hollywoodtimes.net/'), false);
  assert.equal(isHomePageLanding('https://example.com/?p=5', 'https://example.com/?p=5'), false);
});

// The wiring in ingest-urls.js: chooseIngestUrl picks the URL, then the real writer and the real stale check run on it.
const { chooseIngestUrl, movedFromFields } = require('../../scripts/lib/ingest-stored-url.js');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
const { findExistingReviewFile } = require('../../scripts/lib/review-normalization.js');
const { findStaleFieldsAfterUpdate } = require('../../scripts/lib/stale-merge-check.js');
const SHOW = 'redirect-show';
const REQUESTED = 'https://stageandcinema.com/?p=114946';
const PERMALINK = 'https://stageandcinema.com/2026/05/07/a-review/';
const BODY = 'The cast plays this musical with real wit, and the direction keeps every scene moving toward its final song. '.repeat(12).trim();

function ingest(t, { existing = {}, outletId = 'stage-and-cinema', requestedUrl = REQUESTED, finalUrl = PERMALINK, criticName = 'Unknown' } = {}) {
  const reviewTextsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10289-'));
  t.after(() => fs.rmSync(reviewTextsDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(reviewTextsDir, SHOW));
  for (const [file, data] of Object.entries(existing)) {
    fs.mkdirSync(path.dirname(path.join(reviewTextsDir, file)), { recursive: true });
    fs.writeFileSync(path.join(reviewTextsDir, file), JSON.stringify(data));
  }
  const showDir = path.join(reviewTextsDir, SHOW);
  const { url, movedFrom } = chooseIngestUrl({ requestedUrl, finalUrl, showId: SHOW, outletId, reviewTextsDir });
  const preExisting = findExistingReviewFile(showDir, outletId, criticName, url);
  const result = createOrMergeReviewFile(SHOW, {
    outletId, outlet: outletId, criticName, url, source: 'ingest-urls', fields: { fullText: BODY, ...movedFromFields({ movedFrom, url, preExisting }) },
  }, { reviewTextsDir, knownShowIds: [SHOW] });
  const files = fs.readdirSync(showDir).filter((f) => f.endsWith('.json'));
  const landed = result.filepath ? JSON.parse(fs.readFileSync(result.filepath, 'utf8')) : null;
  return { url, result, files, landed, reviewTextsDir, stale: findStaleFieldsAfterUpdate({ preExisting, url, fullText: BODY, landed }) };
}
const held = (extra) => ({ [`${SHOW}/stage-and-cinema--jane-critic.json`]: {
  showId: SHOW, outletId: 'stage-and-cinema', outlet: 'Stage and Cinema', criticName: 'Jane Critic', url: REQUESTED, ...extra } });

test('ingest: a complete ?p=N file with an unread byline gets no second file and no stale url', (t) => {
  const r = ingest(t, { existing: held({ fullText: BODY, contentTier: 'complete' }) });
  assert.deepEqual(r.files, ['stage-and-cinema--jane-critic.json']);
  assert.equal(r.landed.url, REQUESTED);
  assert.deepEqual(r.stale, []);
});

test('ingest: a textless ?p=N stub with a star score keeps the score and gains the text', (t) => {
  const r = ingest(t, { existing: held({ originalScore: '4/5', contentTier: 'stub' }) });
  assert.deepEqual(r.files, ['stage-and-cinema--jane-critic.json']);
  assert.equal(r.landed.fullText, BODY);
  assert.equal(r.landed.originalScore, '4/5');
  assert.deepEqual(r.stale, []);
});

test('ingest: with no file for the requested URL, the new address is stored', (t) => {
  const r = ingest(t, { criticName: 'Jane Critic' });
  assert.equal(r.result.action, 'new');
  assert.equal(r.landed.url, PERMALINK);
  assert.equal(r.landed.fullText, BODY);
  // The old link arriving again: unresolved it makes no second file, resolved it is the same review.
  const again = createOrMergeReviewFile(SHOW, { outletId: 'stage-and-cinema', outlet: 'Stage and Cinema', criticName: 'Unknown', url: REQUESTED, source: 'ingest-urls', fields: { fullText: BODY } }, { reviewTextsDir: r.reviewTextsDir, knownShowIds: [SHOW] });
  assert.match(again.reason || '', /merged-duplicate-url/, JSON.stringify(again));
  assert.equal(chooseIngestUrl({ requestedUrl: REQUESTED, finalUrl: PERMALINK, showId: SHOW, outletId: 'stage-and-cinema', reviewTextsDir: r.reviewTextsDir }).url, PERMALINK);
});

test('ingest: a blocklisted or merged-away link does not return under its new address', (t) => {
  const blocked = ingest(t, { existing: { [`${SHOW}/_blocklist.json`]: { urls: [{ url: REQUESTED, reason: 'deleted' }] } } });
  assert.equal(blocked.result.reason, 'blocklisted-url');
  const merged = ingest(t, { existing: held({ url: 'https://stageandcinema.com/2026/05/09/survivor/', fullText: BODY, mergedDuplicateUrls: [REQUESTED] }) });
  assert.equal(merged.url, REQUESTED);
  assert.deepEqual(merged.files, ['stage-and-cinema--jane-critic.json']);
});

test('chooseIngestUrl keeps a BroadwayWorld city and any address the outlet does not own', (t) => {
  const choose = (outletId, requestedUrl, finalUrl) => chooseIngestUrl({ requestedUrl, finalUrl, showId: SHOW, outletId, reviewTextsDir: os.tmpdir() }).url;
  const bare = 'https://www.broadwayworld.com/article/Review-X-20261201';
  const dallas = 'https://www.broadwayworld.com/dallas/article/Review-X-20261201';
  assert.equal(choose('broadwayworld', dallas, bare), dallas);
  assert.equal(choose('broadwayworld', bare, dallas), dallas);
  assert.equal(choose('stage-and-cinema', REQUESTED, 'https://elsewhere.com/a-review/'), REQUESTED);
});

test('ingest: a sister-paper address is stored under the outlet that was asked for', (t) => {
  const finalUrl = 'https://www.almanacnews.com/ae/2026/07/15/review-x/';
  const r = ingest(t, { outletId: 'palo-alto-online', requestedUrl: 'https://www.paloaltoonline.com/ae/2026/07/15/review-x/', finalUrl });
  assert.equal(r.result.action, 'new', JSON.stringify(r.result));
  assert.equal(r.landed.url, finalUrl);
});

test('chooseIngestUrl keeps the requested URL while a flagged file or another show holds it', (t) => {
  assert.equal(ingest(t, { existing: held({ wrongProduction: true }) }).url, REQUESTED);
  const other = { 'other-show/stage-and-cinema--jane-critic.json': { showId: 'other-show', outletId: 'stage-and-cinema', criticName: 'Jane Critic', url: REQUESTED, fullText: BODY } };
  assert.equal(ingest(t, { existing: other }).url, REQUESTED);
});

test('detects identical bodies under distinct articles of one outlet across shows', () => {
  const { findCrossShowDuplicateBodies } = require('../../scripts/lib/soft-404-body.js');
  const text = 'content '.repeat(400);
  const rows = [
    { file: 'a/a.json', outletId: 'outlet', url: 'https://example.com/a', fullText: text },
    { file: 'b/b.json', outletId: 'outlet', url: 'https://example.com/b', fullText: text },
    { file: 'c/c.json', outletId: 'different', url: 'https://example.org/c', fullText: text },
    { file: 'd/d.json', outletId: 'outlet', url: 'https://example.com/a', fullText: text },
  ];
  assert.deepEqual(findCrossShowDuplicateBodies(rows), [['a/a.json', 'b/b.json', 'd/d.json']]);
  assert.deepEqual(findCrossShowDuplicateBodies([rows[0], rows[3]]), []);
  assert.deepEqual(findCrossShowDuplicateBodies([rows[0], { ...rows[3], url: 'http://www.example.com/a/?utm_source=x' }]), []);
  // ?p=N is the article id, so two of them are two articles.
  const posts = [1, 2].map((n) => ({ ...rows[0], file: `s${n}/a.json`, url: `https://example.com/post.cfm?p=${n}` }));
  assert.equal(findCrossShowDuplicateBodies(posts).length, 1);
});

test('?p=N: a section page is not the article; a script page naming itself without the query still passes', () => {
  const { verifyFetchedUrl } = require('../../scripts/lib/scraper.js');
  const page = (u) => `<html><head><title>x</title><link rel="canonical" href="${u}"></head></html>`;
  const req = 'https://stageandcinema.com/?p=5';
  for (const section of ['https://stageandcinema.com/about/', 'https://stageandcinema.com/category/theatre-news/']) {
    assert.equal(verifyFetchedUrl(page(section), req).verified, false, section);
  }
  const cfm = 'https://www.londontheatrereviews.co.uk/post.cfm?p=28533';
  assert.equal(verifyFetchedUrl(page('https://www.londontheatrereviews.co.uk/post.cfm'), cfm).verified, true);
  assert.equal(verifyFetchedUrl(page('https://stageandcinema.com/reviews'), 'https://stageandcinema.com/reviews/?p=2').verified, false);
});

test('ingest: the old link is remembered on a file that already holds the new address', (t) => {
  const r = ingest(t, { existing: held({ url: PERMALINK, fullText: BODY, contentTier: 'complete' }), criticName: 'Jane Critic' });
  assert.deepEqual(r.files, ['stage-and-cinema--jane-critic.json']);
  assert.deepEqual(r.landed.mergedDuplicateUrls, [REQUESTED]);
});

test('?p=N: a landing elsewhere is refused even with a matching canonical, and a fragment canonical says nothing', () => {
  const { verifyFetchedUrl } = require('../../scripts/lib/scraper.js');
  const page = (u) => `<html><head><title>x</title><link rel="canonical" href="${u}"></head></html>`;
  const req = 'https://stageandcinema.com/?p=5';
  assert.equal(verifyFetchedUrl(page(req), req, 'https://stageandcinema.com/').verified, false);
  assert.equal(verifyFetchedUrl(page('#top'), req, 'https://stageandcinema.com/about/').verified, false);
  assert.equal(verifyFetchedUrl(page('home'), req).reason, 'no_canonical');
  const { findCrossShowDuplicateBodies } = require('../../scripts/lib/soft-404-body.js');
  const rows = ['?p=1', '?utm_source=x&p=1'].map((q, n) => ({ file: `s${n}/a.json`, outletId: 'o', url: `https://example.com/${q}`, fullText: 'content '.repeat(400) }));
  assert.deepEqual(findCrossShowDuplicateBodies(rows), []);
});
