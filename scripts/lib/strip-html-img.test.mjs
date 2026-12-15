import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { stripHtml, stripHtmlKeepParagraphs } = require('./article-extractor.js');

const img = '<img data-attachment-id="1" data-image-description="&lt;p&gt;x&lt;/p&gt; <p>caption > here</p>" data-image-title=\'The "Prom"\' src="https://x.test/a.jpg" srcset="https://x.test/a.jpg 2100w" alt="a">';

test('stripHtml drops img tags whose attributes contain ">" (BRO-9307 cousins)', () => {
  const out = stripHtml(`<p>Before ${img} after the review text.</p>`);
  assert.equal(out, 'Before after the review text.');
});

test('stripHtmlKeepParagraphs drops them too and keeps paragraphs', () => {
  const out = stripHtmlKeepParagraphs(`<p>One.</p><p>${img}</p><p>Two.</p>`);
  assert.equal(out, 'One.\n\nTwo.');
});

test('unquoted apostrophe in an img attribute does not swallow later paragraphs', () => {
  const out = stripHtmlKeepParagraphs("<p>Intro</p><img alt=Don't src=a.jpg><p>Para two here.</p><p>Para three isn't bad.</p>");
  assert.ok(out.includes('Para two here.') && out.includes("Para three isn't bad."), out);
});

test('img matcher caps quoted values and attributes, so unclosed tags cannot rescan the page (deterministic guard)', () => {
  const { IMG_TAG_RE } = require('./article-extractor.js');
  const re = new RegExp(IMG_TAG_RE.source, 'i');
  assert.ok(re.test(`<img a="${'x'.repeat(2500)}">`), 'a 2500-char value still matches');
  assert.ok(!re.test(`<img a="${'x'.repeat(3500)}">`), 'a value past the cap must not match (this cap is what bounds the scan)');
  assert.ok(!re.test(`<img ${Array.from({ length: 70 }, (_, k) => `a${k}=1`).join(' ')}>`), 'past 60 attributes must not match');
});

test('an <img> string inside a script block is removed with the script, in both strippers', () => {
  const html = '<p>Keep</p><script>var t = "<img src=\'x\'>";</script><p>Also keep</p>';
  assert.equal(stripHtml(html), 'Keep Also keep');
  assert.equal(stripHtmlKeepParagraphs(html), 'Keep\n\nAlso keep');
});
