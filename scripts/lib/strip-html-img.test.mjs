// BRO-9418: stripHtml must not leak <img> attribute text when a quoted attribute contains '>'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { stripHtml } = require('./article-extractor.js');

const img = '<img decoding="async" class="wp-image-1 lazyload" src="https://x.test/a.jpg" srcset="https://x.test/a.jpg 1x, https://x.test/b.jpg 2x" data-attachment-id="66835" data-image-description="&lt;p&gt;x&lt;/p&gt; <p>Photo credit: Jeremy Daniel</p>" data-image-caption=\'<p>Cap > tion</p>\' />';

test('img with > inside quoted attributes leaves no attribute text', () => {
  const out = stripHtml(`<p>Before the show.</p>${img}<p>After the show.</p>`);
  assert.equal(out, 'Before the show. After the show.');
  assert.doesNotMatch(out, /srcset=|data-attachment-id|<img|lazyload/);
});

test('plain tags, stray < and unclosed-quote tags still strip sanely', () => {
  assert.equal(stripHtml('<p class="a">Hello <b>world</b></p>'), 'Hello world');
  assert.equal(stripHtml('2 < 3 and it\'s fine'), "2 < 3 and it's fine");
  assert.doesNotMatch(stripHtml('<a href="x>Click</a> here'), /<a|href/);
});
