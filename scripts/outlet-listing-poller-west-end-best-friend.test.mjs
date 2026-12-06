/**
 * BRO-8828: west-end-best-friend's Squarespace RSS holds only the latest 20 posts (~3 days), so
 * Lear (reviewed 2026-12-02, found 2026-12-05 by audit-aggregator-gap), Cranford and The Lives of
 * Others scrolled off before a poll saw them. The poller must also read ?page=2.. of the feed.
 * The fixture is a trimmed live copy of https://www.westendbestfriend.co.uk/news?format=rss&page=2 (2026-12-06).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed } = require('./lib/outlet-listing-helpers');

const cfg = poller.OUTLET_STRATEGY_CONFIG['west-end-best-friend'];

test('west-end-best-friend reads older feed pages, not just the latest 20 posts', () => {
  const urls = (cfg.extraUrls || []).map((e) => (typeof e === 'string' ? e : e.url));
  assert.ok(urls.length >= 3, 'needs ?page=2..4 to reach back ~11 days');
  assert.ok(urls.includes('https://www.westendbestfriend.co.uk/news?format=rss&page=2'));
  for (const id of ['west-end-best-friend', 'theatreandtonic']) {
    const c = poller.OUTLET_STRATEGY_CONFIG[id];
    assert.ok(c.extraUrls.length >= 3 && c.extraUrls.every((e) => e.noPaid && /[?&]format=rss&page=\d$/.test(e.url)), id + ': deep pages must be well-formed and not spend the paid-fetch budget');
  }
});

test('page-2 fixture yields the Lear review through the outlet urlFilter', () => {
  const xml = fs.readFileSync(new URL('./fixtures/west-end-best-friend-feed-page2.xml', import.meta.url), 'utf8');
  const urls = parseRssFeed(xml, new Date('2026-01-01')).map((i) => i.url).filter((u) => cfg.urlFilter.test(u));
  assert.ok(urls.some((u) => u.endsWith('/news/review-lear-the-yard-theatre')), urls.join(','));
});

// Class guard (BRO-8828): any listing config on a Squarespace feed (?format=rss) must page back, since the feed
// caps at 20 posts. Fails if a new Squarespace outlet is added without extraUrls, or either fix is reverted.
test('every Squarespace ?format=rss outlet reads older pages', () => {
  const missing = Object.entries(poller.OUTLET_STRATEGY_CONFIG)
    .filter(([, c]) => c.strategy === 'rss' && /[?&]format=rss/.test(c.url) && !(c.extraUrls || []).length)
    .map(([id]) => id)
    // Checked 2026-12-06: reviewsgate's 20 items span a month (low volume, no gap); off-off-online and
    // unmissabletheatre return 0 items to a plain fetch (a separate fault, not feed depth).
    .filter((id) => !['off-off-online', 'unmissabletheatre', 'reviewsgate'].includes(id));
  assert.deepEqual(missing, []);
});
