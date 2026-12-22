/**
 * BRO-8828, two gaps:
 * 1. Match window: Monument (West End, opened 2026-12-09) was reviewed on day 4, past the old 3-day West End window.
 * 2. Feed depth: the Squarespace RSS holds only the latest 20 posts (~3 days). Lear (posted 2026-12-02) had scrolled
 *    off page 1 when the show was added to shows.json on 2026-12-05, so the poller must also read ?page=2.. .
 * Not gaps: Cranford's 2026-11-04 "miss" was a casting announcement (the poller filed the real 11-15 review), and
 * The Lives of Others was filed by the daily poller in the same minutes as the sweep, before the window poller existed.
 * The fixture is a trimmed live copy of https://www.westendbestfriend.co.uk/news?format=rss&page=2 (2026-12-06).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed, findMatchingShows } = require('./lib/outlet-listing-helpers');
const ow = require('./lib/outlet-opening-window');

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

// Monument went up 2026-12-13 07:33 UTC. The 08:27 window run read the item and dropped it: the show, on day 4, was
// not in the match pool. Reverting 'west-end' in WINDOW_DAYS_BY_CATEGORY fails this.
const monument = { id: 'monument-west-end-2026', title: 'Monument', venue: 'Royal Court Theatre', category: 'west-end', market: 'west-end', status: 'open', openingDate: '2026-12-09' };
const poolAt = (show, iso) => {
  const t = Date.parse(iso);
  return ow.poolForOutlet('west-end-best-friend', ow.selectWindowShows([show], t), ow.selectLateWindowShows([show], t), t);
};

test('a day-4 West End review (Monument) is matched by the opening-window run', () => {
  const pool = poolAt(monument, '2026-12-13T08:27:00Z');
  const hit = findMatchingShows('Review: MONUMENT, Royal Court Theatre', '/news/review-monument-royal-court-theatre', pool, '', { publishDate: '2026-12-13' });
  assert.deepEqual(hit.map((s) => s.id), ['monument-west-end-2026']);
});

test('London markets share one window length; day 7 is in, day 8 is out; Broadway stays at 3', () => {
  assert.equal(ow.windowDaysFor('west-end'), ow.windowDaysFor('off-west-end'));
  assert.equal(poolAt(monument, '2026-12-16T12:00:00Z').length, 1);
  assert.equal(poolAt(monument, '2026-12-17T12:00:00Z').length, 0);
  assert.equal(poolAt({ ...monument, category: 'broadway' }, '2026-12-13T08:27:00Z').length, 0);
});
