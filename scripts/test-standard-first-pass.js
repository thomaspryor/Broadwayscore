#!/usr/bin/env node
'use strict';
require('./lib/refuse-under-bare-node-test.js');
// BRO-8952 class guard: the Evening Standard first pass must see reviews its curated topic page omits
// (Speculations b1303733) and must not file a duplicate stub when the slug was rewritten (Global Majority b1307654).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { OUTLET_STRATEGY_CONFIG, STANDARD_REVIEW_URL_FILTER, alreadyFiled } = require('./outlet-listing-poller');
const { sameArticleUrl } = require('./lib/url-utils');

const cfg = OUTLET_STRATEGY_CONFIG.standard;
assert.ok((cfg.extraSitemaps || []).some(u => /sitemap-recent\.xml$/.test(u)), 'standard reads the 24h sitemap-recent');
for (const u of [
  'https://www.standard.co.uk/culture/theatre/speculations-at-marylebone-theatre-review-b1303733.html',
  'https://www.standard.co.uk/culture/theatre/nero-southwark-playhouse-review-b1304267.html',
  'https://www.standard.co.uk/culture/theatre/global-majority-review-bush-theatre-b1307654.html',
]) assert.ok(cfg.urlFilter.test(u) && STANDARD_REVIEW_URL_FILTER.test(u), `filter admits ${u}`);
assert.ok(!cfg.urlFilter.test('https://www.standard.co.uk/going-out/restaurants/bolo-review-b1303661.html'), 'restaurant reviews stay out');

assert.ok(sameArticleUrl(
  'https://www.standard.co.uk/culture/theatre/global-majority-review-b1307654.html',
  'https://standard.co.uk/culture/theatre/global-majority-review-bush-theatre-b1307654.html'), 'slug rewrite = same article');
assert.ok(!sameArticleUrl('https://www.standard.co.uk/a-b1.html', 'https://www.standard.co.uk/a-b2.html'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'std-'));
const show = 'global-majority-off-west-end-2026';
fs.mkdirSync(path.join(dir, show));
fs.writeFileSync(path.join(dir, show, 'standard--nick-curtis.json'), JSON.stringify({ url: 'https://www.standard.co.uk/culture/theatre/global-majority-review-b1307654.html' }));
assert.ok(alreadyFiled(show, 'standard', 'https://standard.co.uk/culture/theatre/global-majority-review-bush-theatre-b1307654.html', dir), 'no duplicate stub on slug drift');
console.log('standard first pass: ok');
