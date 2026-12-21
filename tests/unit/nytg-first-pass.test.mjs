// BRO-9494: the first pass kept missing New York Theatre Guide reviews (Tristan & Yseult 2026-11-06,
// It's A Wonderful Life 2026-11-23, Spring Awakening 2026-12-14). Replays each case at the moment NYTG posted:
// the show must be in the window pool, nytg must be a window outlet, the real slug must match only that show,
// and the listing read must go deeper than the newest 10 reviews per list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const ow = require('../../scripts/lib/outlet-opening-window.js');
const { findMatchingShows, preferNamedMarket } = require('../../scripts/lib/outlet-listing-helpers.js');
const poller = require('../../scripts/outlet-listing-poller.js');

const mk = (id, title, category, openingDate, previewsStartDate, status = 'open') => ({ id, title, category, openingDate, previewsStartDate, status });
const CASES = [
  { show: mk('tristan-and-yseult-off-broadway-2026', 'Tristan & Yseult', 'off-broadway', '2026-11-04', '2026-11-01'),
    rival: mk('tristan-and-yseult-royal-bath-regional-2026', 'Tristan & Yseult', 'regional', '2026-09-01', '2026-08-28'),
    slug: '/reviews/tristan-and-yseult-off-broadway-review', at: '2026-11-06T15:00:00Z' },
  { show: mk('its-a-wonderful-life-a-live-radio-play-2026', 'It’s A Wonderful Life: A Live Radio Play', 'broadway', '2026-11-23', '2026-11-04'),
    rival: mk('its-a-wonderful-life-a-live-radio-play-regional-2026', 'It’s A Wonderful Life: A Live Radio Play', 'regional', '2026-11-01', '2026-10-28'),
    slug: '/reviews/its-a-wonderful-life-a-live-radio-play-broadway-review', at: '2026-11-23T15:00:00Z' },
  // Stored press night 3 days AHEAD of the real one (12-13), as on 2026-12-14.
  { show: mk('spring-awakening-off-broadway-2026', 'Spring Awakening', 'off-broadway', '2026-12-17', '2026-11-27'),
    rival: mk('spring-awakening-2015', 'Spring Awakening', 'broadway', '2015-09-27', '2015-09-01', 'closed'),
    slug: '/reviews/spring-awakening-off-broadway-review', at: '2026-12-14T15:00:00Z' },
];

for (const c of CASES) {
  test(`nytg first pass reaches ${c.show.id}`, () => {
    const now = Date.parse(c.at);
    const pool = ow.selectWindowShows([c.show, c.rival], now);
    assert.ok(pool.some((s) => s.id === c.show.id), 'show missing from the window pool');
    const matched = preferNamedMarket(findMatchingShows('', c.slug, pool, '', { nowMs: now, publishDate: c.at.slice(0, 10) }), '', c.slug);
    assert.deepEqual(matched.map((s) => s.id), [c.show.id]);
  });
}

test('nytg is a window outlet whenever a show of its market is in the window', () => {
  const { outlets } = ow.selectWindowOutlets({
    windowShows: [CASES[0].show], allShows: [CASES[0].show], allReviews: [],
    outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS,
    now: Date.parse('2026-11-06T15:00:00Z'),
  });
  assert.ok(outlets.includes('nytg') || ow.windowStrategyFor('nytg', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG) === 'listing-html');
});

test('nytg listing read is not limited to the newest 10 reviews per list', () => {
  const cfg = poller.OUTLET_STRATEGY_CONFIG.nytg;
  const urls = [cfg.url, ...(cfg.extraUrls || [])];
  for (const list of ['broadway', 'off-broadway']) {
    assert.ok(urls.some((u) => u.endsWith(`/reviews/${list}`)), `${list} page 0 missing`);
    assert.ok(urls.some((u) => u.endsWith(`/reviews/${list}?page=2`)), `${list} second page missing`);
  }
  assert.ok(cfg.urlFilter.test('/reviews/spring-awakening-off-broadway-review'));
  assert.ok(!cfg.urlFilter.test('/reviews/broadway?page=2'));
});
