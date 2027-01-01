// BRO-10393: a joint byline is not a headline; Talkin' Broadway's printed dateline beats other page stamps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { isCriticNameList } = require('../../scripts/lib/byline-normalization.js');
const { extractPublishDateDetailed } = require('../../scripts/lib/html-publish-date.js');

test('the four-critic Times byline is a list of names, not a headline', () => {
  assert.equal(isCriticNameList('Jane Edwardes, David Dougill, Fiona Mountford and Maxie Szalwinska'), true);
  assert.equal(isCriticNameList('Review: a dazzling, daring and deeply moving night at the theatre'), false);
  const src = readFileSync(new URL('../../scripts/validate-data.js', import.meta.url), 'utf8');
  assert.match(src, /critic\.length > 60 && !isCriticNameList\(critic\)/);
});

const URL_TB = 'https://www.talkinbroadway.com/page/ob/02_28_23b.html';
const page = (body) => `<html><head><meta property="article:published_time" content="2022-02-28"></head><body>${body}${'<p>text</p>'.repeat(20)}</body></html>`;
const line = '<p><b>Theatre Review by James Wilson</b> - February 28, 2023</p>';

test("Talkin' Broadway's printed dateline beats a stamp a year early", () => {
  assert.equal(extractPublishDateDetailed(page(line), URL_TB).date, '2023-02-28');
});

test('two review datelines on one page are not trusted', () => {
  assert.equal(extractPublishDateDetailed(page(line + line.replace('2023', '2021')), URL_TB).date, '2022-02-28');
});

test('other sites are unaffected', () => {
  assert.equal(extractPublishDateDetailed(page(line), 'https://example.com/review').date, '2022-02-28');
});

test('a hyphenated critic name still reads', () => {
  assert.equal(extractPublishDateDetailed(page(line.replace('James Wilson', 'Anne Smith-Jones')), URL_TB).date, '2023-02-28');
});
