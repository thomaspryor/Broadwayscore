import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  parseRoundupUrls, parseArticleSitemaps, classifyRoundupPage,
  discoverRoundupUrlsPlain, LOGIN_EXPIRED_MESSAGE,
} = require('./thestage-fetch.js');
const { extractReviews } = require('./thestage-extract.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const ARCHIVE = path.join(here, '..', '..', 'data', 'aggregator-archive', 'thestage-roundups');

const SITEMAP = `<?xml version="1.0"?><urlset>
<url><loc>https://www.thestage.co.uk/review-round-ups/arcadia-review-round-up</loc></url>
<url><loc>https://www.thestage.co.uk/review-round-ups/the-hills-of-california-review-round-up/</loc></url>
<url><loc>https://www.thestage.co.uk/review-round-ups/arcadia-review-round-up</loc></url>
<url><loc>https://www.thestage.co.uk/news/some-news-story</loc></url>
<url><loc>https://evil.example.com/review-round-ups/x-review-round-up</loc></url>
</urlset>`;

const INDEX = `<sitemapindex>
<sitemap><loc>https://www.thestage.co.uk/SiteMap_TheStage_Articles1_v2.xml</loc></sitemap>
<sitemap><loc>https://www.thestage.co.uk/SiteMap_TheStage_Jobs1_v2.xml</loc></sitemap>
</sitemapindex>`;

test('parseRoundupUrls keeps only Stage roundup paths, normalised and de-duplicated', () => {
  assert.deepEqual(parseRoundupUrls(SITEMAP), [
    'https://www.thestage.co.uk/review-round-ups/arcadia-review-round-up',
    'https://www.thestage.co.uk/review-round-ups/the-hills-of-california-review-round-up',
  ]);
});

test('parseRoundupUrls reads listing-page hrefs too', () => {
  const html = '<a href="/review-round-ups/hamlet-review-round-up">Hamlet</a><a href="/jobs">x</a>';
  assert.deepEqual(parseRoundupUrls(html), ['https://www.thestage.co.uk/review-round-ups/hamlet-review-round-up']);
});

test('parseArticleSitemaps picks article sitemaps only', () => {
  assert.deepEqual(parseArticleSitemaps(INDEX), ['https://www.thestage.co.uk/SiteMap_TheStage_Articles1_v2.xml']);
});

test('classifyRoundupPage separates a dead login from a challenge and template drift', () => {
  assert.equal(classifyRoundupPage('<html/>', 3), 'ok');
  assert.equal(classifyRoundupPage('<a href="/x?utm_source=Reggate">Subscribe to continue</a>', 0), 'gated');
  assert.equal(classifyRoundupPage('<title>Just a moment...</title> Subscribe to continue', 0), 'challenge');
  assert.equal(classifyRoundupPage('<html><body>nothing</body></html>', 0), 'empty');
});

test('discoverRoundupUrlsPlain merges sitemap and listing, survives one failing source', async () => {
  const bodies = {
    'https://www.thestage.co.uk/SiteMap_TheStage_index.xml': INDEX,
    'https://www.thestage.co.uk/SiteMap_TheStage_Articles1_v2.xml': SITEMAP,
    'https://www.thestage.co.uk/review-round-ups/review-round-ups': '<a href="/review-round-ups/hamlet-review-round-up">h</a>',
  };
  const fetchImpl = async (url) => ({ ok: true, status: 200, text: async () => bodies[url] });
  const urls = await discoverRoundupUrlsPlain({ fetchImpl, log: () => {} });
  assert.equal(urls.length, 3);

  const failing = async (url) => url.includes('SiteMap') ? { ok: false, status: 503, text: async () => '' } : fetchImpl(url);
  const fallback = await discoverRoundupUrlsPlain({ fetchImpl: failing, log: () => {} });
  assert.deepEqual(fallback, ['https://www.thestage.co.uk/review-round-ups/hamlet-review-round-up']);
});

test('login-expired message tells the owner what to check, in plain words', () => {
  assert.match(LOGIN_EXPIRED_MESSAGE, /Only the Mac can renew/);
});

test('real archived roundup pages extract rows and are not classed gated', { skip: !fs.existsSync(ARCHIVE) }, () => {
  const files = fs.readdirSync(ARCHIVE).filter((f) => f.endsWith('.html')).slice(0, 5);
  assert.ok(files.length > 0);
  let withRows = 0;
  for (const f of files) {
    const html = fs.readFileSync(path.join(ARCHIVE, f), 'utf8');
    const rows = extractReviews(html, f.replace('.html', ''));
    if (rows.length > 0) { withRows++; assert.equal(classifyRoundupPage(html, rows.length), 'ok'); }
  }
  assert.ok(withRows >= 1);
});

test('parseRoundupUrls keeps venue-suffixed roundup slugs and drops the index pages', () => {
  const xml = `<urlset>
<url><loc>https://www.thestage.co.uk/review-round-ups/arcadia-at-the-old-vic-london-review-round-up-tom-stoppard</loc></url>
<url><loc>https://www.thestage.co.uk/review-round-ups/born-with-teeth-review-round-up-wyndhams-theatre-london</loc></url>
<url><loc>https://www.thestage.co.uk/review-round-ups/martin-guerre-at-the-old-vic-london-review-round-up</loc></url>
<url><loc>https://www.thestage.co.uk/review-round-ups/review-round-ups</loc></url>
</urlset>`;
  const urls = parseRoundupUrls(xml);
  assert.equal(urls.length, 3);
  assert.ok(!urls.some((u) => u.endsWith('/review-round-ups')));
});

test('zeroDataFailure flags a run where every fetch failed even with cached archives', () => {
  const { zeroDataFailure } = require('../scrape-thestage-roundups.js');
  assert.match(zeroDataFailure({ pagesChecked: 0, cached: 35, reviewsExtracted: 0, fetchErrors: 12 }), /Every Stage page fetch failed/);
  assert.equal(zeroDataFailure({ pagesChecked: 3, cached: 35, reviewsExtracted: 0, fetchErrors: 12 }), null);
  assert.equal(zeroDataFailure({ pagesChecked: 0, cached: 35, reviewsExtracted: 0, fetchErrors: 0 }), null);
  assert.match(zeroDataFailure({ pagesChecked: 1, cached: 35, reviewsExtracted: 9, fetchErrors: 57 }), /Nearly every/);
});

// BRO-9840: with the saved login every page came back with the reader's name in <title>.
const { fetchRoundupHtml: fetchOne } = require('./thestage-fetch.js');
const neverPaid = async () => { throw new Error('paid route used'); };
const served = (html) => ({ plain: async () => ({ content: html }), paid: neverPaid });

test('a page whose <title> is the reader\'s name gets its own title back from og:title', async () => {
  const html = '<html><head><title>Jane Reader</title><meta property="og:title" content="Hedda $& Gabler – review round-up"></head></html>';
  const out = await fetchOne('u', served(html));
  assert.match(out, /<title>Hedda \$& Gabler – review round-up<\/title>/);
});

test('an account page served in place of a round-up is a failed fetch, and the log never holds its title', async () => {
  const html = '<html><head><title>Jane Reader</title><link rel="canonical" href="https://www.thestage.co.uk/my-account?u=9"></head><body>Your details</body></html>';
  await assert.rejects(fetchOne('u', served(html)), (e) => /not titled as a round-up/.test(e.message) && /my-account, og/.test(e.message) && !/Jane|u=9/.test(e.message));
});

// Built for BRO-9840: what The Stage serves for every article while the saved login is not honoured.
const ACCOUNT_PAGE = '<title>My account</title><link href="https://www.thestage.co.uk" rel="canonical"><h1>Jane Reader</h1><h2>Jane Reader\u2019s devices (3)</h2><label>jane&#64;x.org</label><button>Sign out all</button>';

test('the saved login being sent to an account page says what the page asks, and hides who the reader is', async () => {
  const err = await fetchOne('u', { plain: async () => ({ content: ACCOUNT_PAGE, finalUrl: 'https://www.thestage.co.uk/my-account/jane-reader?u=jane' }), paid: neverPaid }).catch((e) => e);
  assert.equal(err.accountPage, true);
  assert.match(err.message, /path \/account\/\*; page mentions: devices \| sign out$/);
  assert.doesNotMatch(err.message, /jane|reader|x\.org/i);
});

test('the paid route carries no login, so its home page is only a failed fetch', async () => {
  const err = await fetchOne('u', { plain: async () => null, paid: async () => ({ format: 'html', content: ACCOUNT_PAGE }) }).catch((e) => e);
  assert.equal(err.accountPage, undefined);
  assert.match(err.message, /not titled as a round-up/);
});

test('gate, challenge and ordinary round-up pages are returned unchanged', async () => {
  for (const html of [
    '<title>Subscribe</title><a href="?utm_source=Reggate">x</a>',
    '<title>Just a moment...</title>',
    '<title>Vanya starring Andrew Scott - review round-up</title><meta property="og:title" content="Other - review round-up">',
  ]) assert.equal(await fetchOne('u', served(html)), html);
});

test('the paid route gets the same title repair, and attribute order does not matter', async () => {
  const html = "<title>Jane Reader</title><meta content='Vanya - review round-up' property='og:title'>";
  const out = await fetchOne('u', { plain: async () => null, paid: async () => ({ format: 'html', content: html }) });
  assert.match(out, /<title>Vanya - review round-up<\/title>/);
});
