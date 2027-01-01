// BRO-10453: theamerican.co.uk shows the review in a Calameo embed and keeps its text in one "BODY TEXT" comment.
// Extractors drop comments, so reader submission #1023 was saved as captions plus a copyright footer and refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractArticleTextFromUrl, extractTheAmericanBody, hasOutletExtractor } = require('./article-extractor.js');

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

test('an embed with no text in the markup yields no body from this extractor', () => {
  assert.equal(extractTheAmericanBody(page(`${EMBED}<!-- BODY TEXT -->`)), null);
});

test('other hosts never read a body out of a comment', () => {
  const html = page(`${EMBED}<!-- BODY TEXT ${prose('Hidden')} -->`);
  for (const u of ['https://example.com/review', 'https://nottheamerican.co.uk/review']) {
    assert.doesNotMatch(extractArticleTextFromUrl(html, u) || '', /Hidden/);
  }
});

test('the collector defers to this extractor', () => assert.equal(hasOutletExtractor(URL), true));
