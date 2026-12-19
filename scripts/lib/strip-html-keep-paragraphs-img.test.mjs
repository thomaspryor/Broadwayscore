// BRO-9307: stripHtmlKeepParagraphs must not split an <img> at a "</p>" inside a quoted attribute.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { stripHtmlKeepParagraphs } = require('./article-extractor.js');

const img = '<img data-attachment-id="1" data-image-description="&lt;p&gt;x&lt;/p&gt; <p>caption > here</p>" data-image-title=\'The "Prom"\' src="https://x.test/a.jpg" srcset="https://x.test/a.jpg 2100w" alt="a">';

test('paragraphs survive and no attribute text leaks', () => {
  assert.equal(stripHtmlKeepParagraphs(`<p>One.</p><p>${img}</p><p>Two.</p>`), 'One.\n\nTwo.');
});

test('unquoted apostrophe in an img attribute does not swallow later paragraphs', () => {
  const out = stripHtmlKeepParagraphs("<p>Intro</p><img alt=Don't src=a.jpg><p>Para two here.</p><p>Para three isn't bad.</p>");
  assert.ok(out.includes('Para two here.') && out.includes("Para three isn't bad."), out);
});

test('an <img> string inside a script block goes with the script', () => {
  assert.equal(stripHtmlKeepParagraphs('<p>Keep</p><script>var t = "<img src=\'x\'>";</script><p>Also keep</p>'), 'Keep\n\nAlso keep');
});
