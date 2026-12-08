// BRO-8952 class guard: the Evening Standard first pass must see reviews its curated topic page omits
// (Speculations b1303733) and must not file a duplicate stub when the slug was rewritten (Global Majority b1307654).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { OUTLET_STRATEGY_CONFIG, STANDARD_REVIEW_URL_FILTER, alreadyFiled } = require('../outlet-listing-poller');
const { sameArticleUrl } = require('../lib/url-utils');

test('standard reads sitemap-recent and its filter admits the three missed reviews', () => {
  const cfg = OUTLET_STRATEGY_CONFIG.standard;
  assert.ok((cfg.extraSitemaps || []).some(u => /sitemap-recent\.xml$/.test(u)));
  for (const u of [
    'https://www.standard.co.uk/culture/theatre/speculations-at-marylebone-theatre-review-b1303733.html',
    'https://www.standard.co.uk/culture/theatre/nero-southwark-playhouse-review-b1304267.html',
    'https://www.standard.co.uk/culture/theatre/global-majority-review-bush-theatre-b1307654.html',
  ]) assert.ok(cfg.sitemapUrlFilter.test(u) && STANDARD_REVIEW_URL_FILTER.test(u), u);
  assert.equal(cfg.urlFilter, undefined, 'topic page stays unfiltered');
  assert.ok(!cfg.sitemapUrlFilter.test('https://www.standard.co.uk/culture/theatre/hamlet-casting-announced-b1303000.html'), 'features stay out');
  assert.ok(!cfg.sitemapUrlFilter.test('https://www.standard.co.uk/going-out/restaurants/bolo-review-b1303661.html'));
});

test('slug rewrite of one Standard article is not a new stub', (t) => {
  assert.ok(sameArticleUrl('https://www.standard.co.uk/culture/theatre/global-majority-review-b1307654.html',
    'https://standard.co.uk/culture/theatre/global-majority-review-bush-theatre-b1307654.html'));
  assert.ok(!sameArticleUrl('https://www.standard.co.uk/a-b1.html', 'https://www.standard.co.uk/a-b2.html'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'std-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const show = 'global-majority-off-west-end-2026';
  fs.mkdirSync(path.join(dir, show));
  fs.writeFileSync(path.join(dir, show, 'standard--nick-curtis.json'), JSON.stringify({ url: 'https://www.standard.co.uk/culture/theatre/global-majority-review-b1307654.html' }));
  assert.ok(alreadyFiled(show, 'standard', 'https://standard.co.uk/culture/theatre/global-majority-review-bush-theatre-b1307654.html', dir));
});
