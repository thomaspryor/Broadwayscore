import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { stripLeakedHtmlTags: strip, hasLeakedHtmlTags: has, stripLeakedMarkupRecord } = require('./leaked-html-tags');
const { sanitizeReviewRecord } = require('./review-url-entity-decode');
const { preCleanForStorage } = require('./stored-text-form');

// Synthetic fixtures only: the shapes, never review text.
test('signup boilerplate link keeps its words', () => {
  assert.equal(strip('you agree to our <a href="http://example.com/terms">terms of service</a> and more'),
    'you agree to our terms of service and more');
});

test('br and block tags become breaks, inline tags vanish', () => {
  assert.equal(strip('At the Theatre, <br>1 Main St. <br/>Through June.'), 'At the Theatre,\n1 Main St.\nThrough June.');
  assert.equal(strip('<p>One.</p><p>Two <em>more</em>.</p>'), 'One.\n\nTwo more.');
  assert.equal(strip('The end.</i></b> Book'), 'The end. Book');
});

test('WordPress block comments and figures', () => {
  assert.equal(strip('<!-- wp:paragraph -->\r\nFirst.\n<!-- /wp:paragraph -->\r\n<figure class="a"><figcaption>Caption.</figcaption></figure>'),
    'First.\n\nCaption.');
});

test('iframe, script and style go with their contents', () => {
  assert.equal(strip('A.\n<iframe style="w:1px" src="https://example.com/x" frameborder="0"></iframe>\nB.'), 'A.\n\nB.');
  assert.equal(strip('A. <script>var x = 1;</script>B. <style>.a{}</style>'), 'A. B.');
});

test('comment form tag list is removed whole', () => {
  const t = 'Bravo.\n\nXHTML: You can use these tags: <a href="" title=""> <abbr title=""> <b> <blockquote cite=""> <strike> <strong>';
  assert.equal(strip(t), 'Bravo.');
});

test('a tag inside an attribute value is cut too', () => {
  assert.equal(has(strip('x <span title="in <em>Hello</em>">y</span>')), false);
});

test('prose with angle brackets is left alone', () => {
  for (const t of ['5 < 6 and 7 > 2', 'a <b and c> story', 'the <Unknown> play', 'I <3 it']) {
    assert.equal(strip(t), t);
  }
});

test('save path: record stripped once, breadcrumb names the prior text', () => {
  const d = { fullText: 'Good <p>show</p> here<img src="a.jpg" alt="x">', wordCount: 9 };
  const out = sanitizeReviewRecord(d);
  assert.equal(has(out.fullText), false);
  assert.equal(out.fullTextTrimmed.fromLength, d.fullText.length);
  assert.equal(out.fullTextTrimmed.toLength, out.fullText.length);
  assert.equal(out.wordCount, out.fullText.split(/\s+/).length);
  assert.equal(sanitizeReviewRecord(out), out);
  const locked = { ...d, _locked: true };
  assert.equal(stripLeakedMarkupRecord(locked), locked);
});

test('fetch path strips before storing', () => {
  assert.equal(has(preCleanForStorage('One <a href="http://example.com">two</a> three.')), false);
  assert.equal(has(preCleanForStorage('One &lt;em&gt;two&lt;/em&gt; three.')), false);
});

test('an earlier trim breadcrumb is chained, not lost', () => {
  const prior = { reason: 'earlier', fromLength: 90, toLength: 20, at: '2026-01-01T00:00:00Z' };
  const out = stripLeakedMarkupRecord({ fullText: '<p>Kept words.</p>', fullTextTrimmed: prior });
  assert.deepEqual(out.fullTextTrimmed.previous, prior);
});

test('a long run of spaces stays fast', () => {
  const t0 = Date.now();
  strip('<p>' + ' '.repeat(200000) + 'x');
  assert.ok(Date.now() - t0 < 2000);
});

test('a tag cut off at the end of a page is removed', () => {
  assert.equal(strip('The end.\n<p class="social-title"'), 'The end.');
});

test('curly-quoted attributes are still a tag', () => {
  assert.equal(strip('A.<iframe width=\u201d560\u2033 allow=\u201da; b\u201d allowfullscreen></iframe> B.'), 'A. B.');
});

test('an unclosed script keeps its tag so the code stays findable', () => {
  const t = 'a <script>if(x){}</scr';
  assert.equal(strip(t), t);
});
