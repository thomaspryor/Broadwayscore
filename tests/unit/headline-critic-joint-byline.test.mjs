// BRO-10393: a joint byline is not a headline; the Seagull year typo is covered by BRO-9295's narrow rule.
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

test("the Seagull page (title year typo) reads as the dateline's year through the page reader", () => {
  const html = `<html><head><title>Talkin' Broadway Off-Broadway - "The Seagull/Woodstock, NY" - 2/28/22</title></head><body><section class="page"><b>Theatre Review by</b> James Wilson - February 28, 2023<br>${'Review body. '.repeat(20)}</section></body></html>`;
  assert.equal(extractPublishDateDetailed(html, 'https://www.talkinbroadway.com/page/ob/02_28_23b.html').date, '2023-02-28');
});
