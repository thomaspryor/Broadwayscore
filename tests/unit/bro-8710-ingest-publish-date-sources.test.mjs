// BRO-8710: two local outlets whose pages print no date the extractor could read, so every
// ingest landed undated and the regional publish-date check re-failed as new reviews came in.
//  - Around the Town Chicago (WordPress): no meta, JSON-LD or <time>; the post's REST record has it.
//  - Talkin' Broadway regional: undated byline; the page <title> ends with the review date.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { wpRestPostRef, dateFromWpRecord, wpRestPublishDate } = require('../../scripts/lib/wp-rest-publish-date.js');
const { extractPublishDate } = require('../../scripts/lib/article-extractor.js');

const ATT_URL = 'https://aroundthetownchicago.com/theatre-reviews/the-christmas-schooner-5/';
// Shape of the live page (2026-12-13): REST link in the head, postid body class, sidebar dates only.
const attHtml = (restHref = 'https://aroundthetownchicago.com/wp-json/wp/v2/posts/52646', bodyId = 52646) => `<html><head>
<title>The Christmas Schooner - Around the Town Chicago</title>
<link rel="alternate" title="oEmbed (JSON)" type="application/json+oembed" href="https://aroundthetownchicago.com/wp-json/oembed/1.0/embed?url=x" />
<link rel="alternate" title="JSON" type="application/json" href="${restHref}" />
</head><body class="post-template-default single single-post postid-${bodyId} single-format-standard">
<article><p>Review body.</p></article>
<aside><ul><li>December 1, 2026</li><li>December 10, 2026</li><li>December 12, 2026</li></ul></aside>
</body></html>`;

test('ATT page: no date the HTML extractor can read (why the REST record is needed)', () => {
  assert.equal(extractPublishDate(attHtml(), ATT_URL), null);
});

test('ATT page: the REST record named in the head is found', () => {
  assert.deepEqual(wpRestPostRef(attHtml(), ATT_URL), { apiUrl: 'https://aroundthetownchicago.com/wp-json/wp/v2/posts/52646', postId: 52646 });
});

test('REST link on another host (an archive.org copy rewrites it) is refused', () => {
  assert.equal(wpRestPostRef(attHtml('https://web.archive.org/web/2026/https://aroundthetownchicago.com/wp-json/wp/v2/posts/52646'), ATT_URL), null);
  assert.equal(wpRestPostRef(attHtml('https://othersite.com/wp-json/wp/v2/posts/52646'), ATT_URL), null);
});

test('body postid naming a different post is refused', () => {
  assert.equal(wpRestPostRef(attHtml(undefined, 999), ATT_URL), null);
});

test('record whose link or id is not this page is refused', () => {
  const now = new Date('2026-12-13T00:00:00Z');
  const ok = { id: 52646, date: '2026-12-06T05:40:29', link: ATT_URL };
  assert.equal(dateFromWpRecord(ok, { postId: 52646, pageUrl: ATT_URL, now }), '2026-12-06');
  assert.equal(dateFromWpRecord({ ...ok, link: 'https://aroundthetownchicago.com/theatre-reviews/other/' }, { postId: 52646, pageUrl: ATT_URL, now }), null);
  assert.equal(dateFromWpRecord({ ...ok, id: 1 }, { postId: 52646, pageUrl: ATT_URL, now }), null);
  assert.equal(dateFromWpRecord({ ...ok, date: '2026-02-30T00:00:00' }, { postId: 52646, pageUrl: ATT_URL, now }), null);
  assert.equal(dateFromWpRecord({ ...ok, date: '2027-06-01T00:00:00' }, { postId: 52646, pageUrl: ATT_URL, now }), null);
  assert.equal(dateFromWpRecord([ok], { postId: 52646, pageUrl: ATT_URL, now }), null);
});

test('wpRestPublishDate reads the record through the injected fetcher; a failed fetch is null', async () => {
  const calls = [];
  const fetchJSON = async (u) => { calls.push(u); return { id: 52646, date: '2026-12-06T05:40:29', link: ATT_URL }; };
  assert.equal(await wpRestPublishDate(attHtml(), ATT_URL, { fetchJSON, now: new Date('2026-12-13T00:00:00Z') }), '2026-12-06');
  assert.deepEqual(calls, ['https://aroundthetownchicago.com/wp-json/wp/v2/posts/52646?_fields=id,date,link']);
  assert.equal(await wpRestPublishDate(attHtml(), ATT_URL, { fetchJSON: async () => { throw new Error('HTTP 406'); } }), null);
  assert.equal(await wpRestPublishDate('<html><body>no rest link</body></html>', ATT_URL, { fetchJSON: async () => { throw new Error('must not be called'); } }), null);
});

const TB_URL = 'https://www.talkinbroadway.com/page/regional/chicago/ch960.html';
const tbHtml = (title, body = 'Theater Wit<br> </font>Review by Kelly MacBlane </p><P>Review body.') =>
  `<html><head><title>${title}</title></head><body><section class="page">${body}</section></body></html>`;

test('TB regional page: the <title> date fills publishDate', () => {
  // Live title shape, recorded by the bro-8710-tb2 plan (2026-12-09): `Chicago - "Constellations" - 11/21/26`.
  assert.equal(extractPublishDate(tbHtml('Chicago - "Constellations" - 11/21/26'), 'https://www.talkinbroadway.com/page/regional/chicago/ch952.html'), '2026-11-21');
  assert.equal(extractPublishDate(tbHtml('Talkin\' Broadway Off-Broadway - "Good Time Charlie" - 10/9/26'), 'https://www.talkinbroadway.com/page/ob/goodtime.html'), '2026-10-09');
  assert.equal(extractPublishDate(tbHtml('Chicago - &quot;Constellations&quot; - 11/21/26'), 'https://www.talkinbroadway.com/page/regional/chicago/ch952.html'), '2026-11-21');
});

test('BRO-9295: the byline year beats a typo in the TB title, and only for the same day', () => {
  const url = 'https://www.talkinbroadway.com/page/ob/02_28_23b.html';
  const page = (by) => tbHtml('Talkin\' Broadway Off-Broadway - "The Seagull/Woodstock, NY" - 2/28/22', `<b>Theatre Review by</b> James Wilson - ${by}<br>Review body.`);
  assert.equal(extractPublishDate(page('February 28, 2023'), url), '2023-02-28');
  assert.equal(extractPublishDate(page('February 28, 2022'), url), '2022-02-28');
  assert.equal(extractPublishDate(page('March 5, 2023'), url), '2022-02-28', 'another day is no evidence about the year');
  assert.equal(extractPublishDate(page('February 28, 2099'), url), '2022-02-28', 'never a future date');
});

test('TB title date is not read on other hosts, without a quoted show, or when impossible', () => {
  const t = 'Talkin\' Broadway Regional - Chicago - "Who\'s Holiday!" - 12/9/26';
  assert.equal(extractPublishDate(tbHtml(t), 'https://example.com/review.html'), null);
  assert.equal(extractPublishDate(tbHtml('Talkin\' Broadway Regional - Chicago - 12/9/26'), TB_URL), null);
  assert.equal(extractPublishDate(tbHtml('Talkin\' Broadway - "Show" - 2/30/26'), TB_URL), null);
  // The OB index page shows whatever TB ran last (BRO-4437): its title dates no one review.
  assert.equal(extractPublishDate(tbHtml(t), 'https://www.talkinbroadway.com/page/ob/index.html'), null);
});

test('TB "Past Reviews" page (several stacked reviews) is not dated from its title', () => {
  const body = 'Review by Kelly MacBlane </p><P>2026 run. <hr> Review by Christine Malcom </p><P>2024 run.';
  assert.equal(extractPublishDate(tbHtml('Talkin\' Broadway Regional - Chicago - "A Christmas Carol" - 12/9/26', body), TB_URL), null);
});
