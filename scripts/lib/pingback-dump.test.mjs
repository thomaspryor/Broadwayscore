import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pingbackDump } = require('./pingback-dump.js');
const { extractArticleText, isExclusiveExtractorHost } = require('./article-extractor.js');

const review = 'The production offers a thoughtful interpretation with excellent performances and a compelling emotional journey. '.repeat(16);
const comments = ('A reader says something unrelated to the review. […] […] ').repeat(12);
const page = `<html><body><article class="post"><div class="entry-content"><p>${review}</p><div class="sharedaddy">Share this review</div></div></article><section id="comments"><p>${comments}</p></section></body></html>`;

test('detects paired pingbacks but preserves actual review prose', () => {
  assert.equal(pingbackDump(comments).dump, true);
  assert.equal(pingbackDump(review).dump, false);
  assert.equal(pingbackDump(review + comments).dump, false);
});

test('Front Mezz post body is authoritative over comments', () => {
  const text = extractArticleText(page, 'frontmezzjunkies.com');
  assert.ok(text?.includes('thoughtful interpretation'));
  assert.ok(!text.includes('reader says'));
  assert.ok(!text.includes('Share this review'));
  assert.equal(isExclusiveExtractorHost('https://frontmezzjunkies.com/post'), true);
});

test('missing post body does not fall back to comments', () => {
  assert.equal(extractArticleText(`<section id="comments"><p>${comments}</p></section>`, 'frontmezzjunkies.com'), null);
});
