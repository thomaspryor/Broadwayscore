// BRO-10453: theamerican.co.uk shows the review in a Calameo embed and keeps its text in one "BODY TEXT" comment.
// Extractors drop comments, so reader submission #1023 was saved as captions plus a copyright footer and refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractArticleTextFromUrl, extractTheAmericanBody, hasOutletExtractor } = require('./article-extractor.js');
const { extractTextFromHtml } = require('../collect-review-texts.js');

const URL = 'https://www.theamerican.co.uk/pr/rev-th-Example-Play';
const prose = (lead) => `${lead} synthetic sentence about a revival,  its cast and its staging. `.repeat(6).trim();
const page = (body) => `<html><body><center><h1>Example Play</h1>
<!--Subhead
<h4>A dek</h4>
-->
<p><b>By Example Playwright</b></p>
<p><SPAN class="footer">By A Critic | Published on October 2, 2026</SPAN></p>
${body}
<!--End Image
<div class="headlineitem"><p><img src="x.jpg"><SPAN class="footer">Second caption</SPAN></p></div>-->
<p><a href="/pr/news-index.php">MORE NEWS</a></p>
<div><span class="footer">&#169; All contents of www.theamerican.co.uk are copyright. ${'While every effort is made the publishers cannot accept liability. '.repeat(6)}</span></div>
</center></body></html>`;
const EMBED = '<!-- CALAMEO EMBED -->\n<div><iframe src="//v.calameo.com/?bkcode=1"></iframe></div>\n';

test('embed layout: the commented body is returned, without captions or footer', () => {
  const html = page(`${EMBED}<!-- BODY TEXT ${prose('First')} ${prose('Last')}\n-->`);
  const text = extractArticleTextFromUrl(html, URL);
  assert.ok(text.startsWith('First synthetic'), text);
  assert.ok(text.endsWith('its staging.'), text);
  assert.doesNotMatch(text, /All contents|Second caption|BODY TEXT|-->/);
  assert.doesNotMatch(text, / {2}/);
});

test('split layout: a body spread over several comments keeps every part and drops the inset caption', () => {
  const html = page(`${EMBED}<!-- BODY TEXT \n<p>${prose('Opening')}</p>-->\n
<!--Inset Image\n<div class="itemrightvar"><img src="y.jpg" alt="Example"><SPAN class="footer">Inset caption <small>PHOTO: X</small></SPAN></div>-->
<!--\n<p>${prose('Middle')}</p>\n<p>${prose('Ending')}</p>\n-->`);
  const text = extractArticleTextFromUrl(html, URL);
  assert.match(text, /^Opening synthetic[\s\S]*\n\nMiddle synthetic[\s\S]*\n\nEnding synthetic/);
  assert.doesNotMatch(text, /Inset|PHOTO|Second caption|All contents|--/);
});

test('open layout: the marker is closed and the text is printed after it', () => {
  const html = page(`<!-- BODY TEXT -->\n<p>${prose('Visible')}</p>\n<!--Inset Image-->\n<p>${prose('Closing')}</p>`);
  const text = extractArticleTextFromUrl(html, URL);
  assert.match(text, /^Visible synthetic[\s\S]*Closing synthetic/);
  assert.doesNotMatch(text, /All contents|Inset/);
});

test('an embed page with no text in the markup is a failed extraction, never captions and a footer', () => {
  const html = page(`${EMBED}<!-- BODY TEXT -->`);
  assert.equal(extractArticleTextFromUrl(html, URL), null);
  assert.equal(extractTextFromHtml(html, URL), '', 'the collector path too');
});

test('2022 layout without the End Image label still ends before the footer', () => {
  const html = page(`<!-- BODY TEXT -->\n<p>${prose('Visible')}</p>`).replace(/<!--End Image[\s\S]*?-->/, '');
  const text = extractArticleTextFromUrl(html, URL);
  assert.match(text, /^Visible synthetic/);
  assert.doesNotMatch(text, /MORE NEWS|All contents/);
});

test('captions are dropped however the class is written', () => {
  for (const cls of ["class='footer'", 'class="footer caption"']) {
    const html = page(`<!-- BODY TEXT -->\n<p>${prose('Visible')}</p><span ${cls}>Inset caption</span>`);
    assert.doesNotMatch(extractArticleTextFromUrl(html, URL), /Inset caption/);
  }
});

test('other hosts never read a body out of a comment', () => {
  const html = page(`${EMBED}<!-- BODY TEXT ${prose('Hidden')} -->`);
  for (const u of ['https://example.com/review', 'https://nottheamerican.co.uk/review']) {
    assert.doesNotMatch(extractArticleTextFromUrl(html, u) || '', /Hidden/);
  }
});

test('the collector keeps this body even when the page header is long next to a short review', () => {
  assert.equal(hasOutletExtractor(URL), true);
  const header = `<p>${'Header credit line naming many people, a venue and the dates of the run. '.repeat(8)}</p>`;
  const text = extractTextFromHtml(page(`${header}${EMBED}<!-- BODY TEXT ${prose('Short')} -->`), URL);
  assert.match(text, /^Short synthetic/);
  assert.doesNotMatch(text, /Header credit/);
});
