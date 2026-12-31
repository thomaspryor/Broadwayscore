// BRO-10289 class guard, blocking batch: the verifier and duplicate-body rules on fixed inputs (no live data).
// The writer wiring is in fetch-same-article-redirect.test.mjs (live-data lane).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../../scripts/lib/url-discovery.js'); // injects the outlet registry's domain aliases into the verifier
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
