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

test('Front Mezz Jetpack image attributes never leak into the stored body (BRO-9307)', () => {
  const img = '<img data-attachment-id="1" data-image-title="The Prom\n\n" data-image-description="&lt;p&gt;x&lt;/p&gt;" data-medium-file="https://frontmezzjunkies.com/a.jpg?w=300" src="https://frontmezzjunkies.com/a.jpg" class="size-full" alt="The Prom" srcset="https://frontmezzjunkies.com/a.jpg 2100w, https://frontmezzjunkies.com/a.jpg?w=150 150w" sizes="(max-width: 2100px) 100vw, 2100px">';
  const html = `<html><body><article class="post"><div class="entry-content"><p>${img}</p><figure><img src="https://frontmezzjunkies.com/b.jpg" alt="x"></figure><p>${review}</p><div class="sharedaddy">Share</div></div></article></body></html>`;
  const text = extractArticleText(html, 'frontmezzjunkies.com');
  assert.ok(text.includes('thoughtful interpretation'));
  assert.ok(!/srcset|data-|<img|https?:|sizes=/.test(text), text.slice(0, 200));
});
