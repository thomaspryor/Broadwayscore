// BRO-9312: outlets that print the day only in their own markup, and the guard for the next unknown shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractPublishDateFromHtml, pageCarriesDate, undatedPageWarning, pageDatePreferringRecord } = require('../../scripts/lib/html-publish-date.js');

// Padded past the reader's 100-character floor.
const page = (body) => `<html><body><p>${"Theatre prose. ".repeat(8)}</p>${body}</body></html>`;
const SHAPES = [
  ['https://musicaltheatrereview.com/x/', '<h1 class="title">Fantasy</h1><div class="post-meta"><span class=small>on</span> <abbr class="date time published" title="2026-02-10T17:49:52+0000">Tuesday, 10 February, 2026</abbr></div>', '2026-02-10'],
  ['https://www.acrossthearts.co.uk/x/', 'Posted by <a href="/news/artsblog/user/michaelcox/">Across the Arts</a> on December 15, 2026, at 9.49am', '2026-12-15'],
  ['https://www.weekendnotes.co.uk/x/', '!date 28/10/2026 -- 19/06/2027<div class="w3-small">338543 - 2026-10-31 10:07:38</div>', '2026-10-31'],
  ['https://4columns.org/x', '<div class="column-date"><a href="/?date=2026-06-05">06.05.26</a></div>', '2026-06-05'],
];

test('each outlet shape is read on its own site only, and never picked from two', () => {
  for (const [url, body, date] of SHAPES) {
    assert.equal(extractPublishDateFromHtml(page(body), url), date, url);
    // The general dateline reader already takes a lone class="published" element on any site.
    if (!url.includes('musicaltheatre')) assert.equal(extractPublishDateFromHtml(page(body), 'https://example.com/x'), null, `elsewhere: ${url}`);
    if (!url.includes('musicaltheatre')) assert.equal(extractPublishDateFromHtml(page(body + body), url), null, `twice: ${url}`);
  }
});

test('a page that marks a date is told apart from one that only mentions dates', () => {
  for (const [, body] of [SHAPES[0], SHAPES[1], SHAPES[3]]) assert.equal(pageCarriesDate(page(body)), true, body);
  assert.equal(pageCarriesDate('<meta property="article:published_time" content="soon">'), true);
  assert.equal(pageCarriesDate(page('<p>Performances: May 29, 2026 through June 28, 2026</p>')), false);
  assert.equal(pageCarriesDate(null), false);
});

test('a stamp in a comment, a script or a sidebar is another post\'s, and a link address is not a date', () => {
  for (const [url, body] of SHAPES) {
    for (const hidden of [`<aside>${body}</aside>`, `<!-- ${body} -->`, `<script>${body}</script>`]) {
      assert.equal(extractPublishDateFromHtml(page(hidden), url), null, `${url} ${hidden.slice(0, 10)}`);
    }
  }
  const moved = '<div class="column-date"><a href="/?date=2026-06-05">06.12.26</a></div>';
  assert.equal(extractPublishDateFromHtml(page(moved), SHAPES[3][0]), '2026-06-12');
});

test('a printed dateline still yields to the post record', async () => {
  const [url, body] = SHAPES[0];
  assert.equal(await pageDatePreferringRecord(page(body), url, async () => '2026-02-11'), '2026-02-11');
});

test('the warning the shared writer prints names the page', () => {
  const marked = page('<div class="publish-date">soon</div>');
  assert.match(undatedPageWarning(marked, 'https://example.com/r'), /^::warning::.*example\.com\/r/);
  assert.equal(undatedPageWarning(page(''), 'https://example.com/r'), null);
  const src = require('node:fs').readFileSync(new URL('../../scripts/lib/review-file-writer.js', import.meta.url), 'utf8');
  assert.match(src, /const \{ resolveMissingPublishDate, undatedPageWarning \}[\s\S]*undatedPageWarning\(input\.html/);
});
