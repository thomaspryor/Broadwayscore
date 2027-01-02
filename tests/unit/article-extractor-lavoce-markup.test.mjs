// BRO-10468: La Voce dropped articleBody from its JSON-LD (Dec 2026), so the reader returned nothing and every new review was
// filed without text. The body is now read from the page itself, between the reading-time line and the subscribe box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractArticleText } = require('../../scripts/lib/article-extractor.js');

const URL_ = 'https://lavocedinewyork.com/en/new-york/2026/12/27/two-invented-shows/';
const LONG = 'An invented sentence about an invented play goes here to fill the page. '.repeat(4);
const page = ({ ld = {}, end = '<aside class="vny-sub-box"><p>Subscribe for only $6</p></aside>', time = '<div class="jeg_meta_reading_time"> <span> Time: 4 mins read </span></div>' } = {}) => `<html><head>
<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', headline: 'Two Invented Shows', ...ld })}</script></head><body>
<h1 class="jeg_post_title">Two Invented Shows</h1><p>Menu words that are not the review.</p>${time}
<div><p><strong>Show One</strong><br>★★★ out of five</p><p>${LONG}</p>
<figure class="wp-caption"><img src="x.jpg"><figcaption>Photo caption words</figcaption></figure>
<h3>Show Two</h3><p>${LONG}</p></div>${end}
<div class="jeg_share_button share-float"><span>Share on Facebook</span></div><p>Related story words.</p></body></html>`;

test('no articleBody: the body comes from the page, without menu, captions, subscribe box or related stories', () => {
  const t = extractArticleText(page(), URL_);
  assert.ok(t && t.startsWith('Show One'), String(t).slice(0, 80));
  assert.match(t, /\n\nShow Two\n\n/, 'headings keep their own line, which the multi-show splitter needs');
  for (const junk of [/Menu words/, /mins read/, /caption/i, /Subscribe/, /Share on/, /Related story/]) assert.doesNotMatch(t, junk);
});

test('a page with no subscribe box ends at the share bar', () => {
  const t = extractArticleText(page({ end: '' }), URL_);
  assert.ok(t.includes('Show Two'));
  assert.doesNotMatch(t, /Share on|Related story/);
});

test('articleBody still wins when the page carries it', () => {
  assert.match(extractArticleText(page({ ld: { articleBody: `From the data block. ${LONG}${LONG}` } }), URL_), /^From the data block/);
});

test('a page missing either mark gives nothing rather than page chrome', () => {
  assert.equal(extractArticleText(page({ time: '' }), URL_), null);
  assert.equal(extractArticleText(page({ end: '' }).replace('jeg_share_button', 'other'), URL_), null);
});
