// BRO-8035: the exact post time opening-grade.js compares a find against.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractPublishedAt } = require('./article-extractor.js');
const { applyUrlChangeInvariant } = require('./url-change-invariant.js');

const URL_ = 'https://www.londontheatre1.com/reviews/a-dickens-of-a-christmas-park-theatre/';
const og = (v) => `<meta property="article:published_time" content="${v}" />`;
const ld = (url, v) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'Article', mainEntityOfPage: url, datePublished: v })}</script>`;
const at = (html) => extractPublishedAt(html, URL_, { nowMs: Date.parse('2026-12-30T00:00:00Z') });

test('reads an offset-qualified stamp as an exact UTC instant', () => {
  assert.equal(at(og('2026-12-19T13:29:39+00:00')), '2026-12-19T13:29:39.000Z');
  assert.equal(at(og('2026-12-19T13:29:39-0500')), '2026-12-19T18:29:39.000Z');
  assert.equal(at(ld(URL_, '2026-12-19T13:29:39Z')), '2026-12-19T13:29:39.000Z');
});
test('refuses stamps that cannot say how long ago it was posted', () => {
  for (const v of ['2026-12-19', '2026-12-19T00:00:00+00:00', '2026-12-19T13:29:39', 'December 19, 2026', '2027-01-05T10:00:00Z']) assert.equal(at(og(v)), null, v);
  assert.equal(at(ld('https://www.londontheatre1.com/reviews/another-show/', '2026-12-19T13:29:39Z')), null, 'a related article');
  assert.equal(extractPublishedAt('', URL_), null);
  assert.equal(extractPublishedAt(null, URL_), null);
});
test('a republished page keeps its earliest stamp', () => {
  assert.equal(at(og('2026-12-20T09:00:00Z') + ld(URL_, '2026-12-19T13:29:39Z')), '2026-12-19T13:29:39.000Z');
});
test('the post time goes when the review moves to another url', () => {
  const old = { url: 'https://x.com/a', pagePublishedAt: '2026-12-19T13:29:39.000Z' };
  const merged = { ...old, url: 'https://x.com/b' };
  assert.ok(applyUrlChangeInvariant(old, merged).cleared.includes('pagePublishedAt'));
  assert.equal(merged.pagePublishedAt, undefined);
});
test('a refused url replacement takes its post time back out', () => {
  const { revertBodyFromRefusedUrl } = require('./review-file-writer.js');
  const before = { url: 'https://x.com/a' };
  const incoming = { pagePublishedAt: '2026-12-19T13:29:39.000Z' };
  const merged = { ...before, ...incoming };
  assert.ok(revertBodyFromRefusedUrl(before, merged, { url: 'https://x.com/b' }, incoming).includes('pagePublishedAt'));
  assert.equal(merged.pagePublishedAt, undefined);
});
