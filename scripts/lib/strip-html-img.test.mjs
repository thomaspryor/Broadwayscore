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
