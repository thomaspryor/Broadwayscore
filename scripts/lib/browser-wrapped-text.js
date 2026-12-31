'use strict';
/**
 * browser-wrapped-text.js (BRO-10359)
 *
 * A fetch tier that uses a real browser returns a feed, sitemap or JSON URL as the browser's own
 * text view: `<html>…<body><pre>` with `<`, `>` and `&` escaped. The body is all there, but a
 * reader that looks for `<rss` or parses JSON throws it away as a block page. Washington Square
 * News's feed was paid for and discarded this way every day from 2026-12-26, and the same shape
 * was fixed for JSON alone in BRO-7239.
 */
const WRAPPED_RE = /^\s*(?:<!doctype html[^>]*>\s*)?(?:<html[^>]*>[\s\S]{0,2000}?<body[^>]*>\s*)?<pre[^>]*>([\s\S]*)<\/pre>\s*(?:<div[^>]*>\s*<\/div>\s*)?(?:<\/body>\s*<\/html>\s*)?$/i;

/** The original body of a browser-wrapped text response; anything else is returned unchanged. */
function unwrapBrowserText(raw) {
  const m = WRAPPED_RE.exec(String(raw || ''));
  if (!m) return raw;
  return m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

module.exports = { unwrapBrowserText };
