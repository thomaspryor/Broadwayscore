/**
 * BRO-9656: theatre-south-east had no listing strategy, so opening-window runs skipped it (SERP-only) and the first
 * pass missed It's a Wonderful Life, One Day and Sherlock's Last Tape (found later by audit-aggregator-gap).
 * Each past case is replayed through the poller's own steps (outlet selection, feed read, filing decision) at the
 * time of the first real window run after the review went up, with the feed as it stood then.
 * Fixture: real items of https://theatresoutheast.com/category/reviews/feed/ (read 2026-12-31).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture: showsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', showsFixture([])); // BRO-8107: never the live show list
const poller = require('./outlet-listing-poller.js');
const ow = require('./lib/outlet-opening-window.js');
const { decideFiling } = require('./lib/outlet-item-filing.js');

const OUTLET = 'theatre-south-east';
const FEED_SIZE = 10; // items WordPress serves per feed page
const DAY_MS = 24 * 60 * 60 * 1000;
const cfg = poller.OUTLET_STRATEGY_CONFIG[OUTLET];
const xml = fs.readFileSync(new URL('./fixtures/theatre-south-east-feed.xml', import.meta.url), 'utf8');
const feedItems = (xml.match(/<item>[\s\S]*?<\/item>/g) || [])
  .map((body) => ({ body, at: Date.parse(body.match(/<pubDate>([^<]*)/)[1]) }));

/** The items the poller keeps from the feed as the outlet served it at `now`: its newest 10 reviews up to then. */
function keptAt(now) {
  assert.ok(cfg, `${OUTLET} missing from OUTLET_STRATEGY_CONFIG`);
  const page = feedItems.filter((i) => i.at <= now).sort((a, b) => b.at - a.at).slice(0, FEED_SIZE);
  const feed = `<rss><channel>${page.map((i) => i.body).join('')}</channel></rss>`;
  return poller.applyRssFilters(poller.rssItemsInWindow(feed, cfg, new Date(now - 7 * DAY_MS), now), cfg);
}

const SHOWS = [
  { id: 'its-a-wonderful-life-off-west-end-2026', title: 'It’s a Wonderful Life', venue: 'Jermyn Street Theatre', category: 'off-west-end', status: 'open', previewsStartDate: '2026-11-19', openingDate: '2026-11-24', closingDate: '2027-01-10' },
  { id: 'one-day-the-musical-west-end-2026', title: 'One Day – The Musical', venue: 'Garrick Theatre', category: 'west-end', status: 'open', previewsStartDate: '2026-11-17', openingDate: '2026-12-10', closingDate: '2027-03-14' },
  { id: 'sherlocks-last-tape-off-west-end-2026', title: "Sherlock's Last Tape", venue: 'Southwark Playhouse', category: 'off-west-end', status: 'open', previewsStartDate: '2026-12-10', openingDate: '2026-12-15', closingDate: '2027-01-09' },
];
// Shows the outlet had reviewed before, one per market: what makes it an outlet a window run reads.
const EARLIER = [
  { id: 'affluenza-off-west-end-2026', title: 'Affluenza', category: 'off-west-end', openingDate: '2026-10-05', status: 'closed' },
  { id: 'the-cherry-orchard-west-end-2026', title: 'The Cherry Orchard', category: 'west-end', openingDate: '2026-10-15', status: 'closed' },
];

// firstRun: the first successful "Outlet Listing Poller (Opening Window)" run after the review was posted.
const CASES = [
  { id: 'its-a-wonderful-life-off-west-end-2026', firstRun: '2026-11-28T17:33:02Z', slug: 'its-a-wonderful-life-jermyn-street-theatre-review' },
  { id: 'one-day-the-musical-west-end-2026', firstRun: '2026-12-13T20:51:55Z', slug: 'one-day-the-musical-garrick-theatre-review' },
  { id: 'sherlocks-last-tape-off-west-end-2026', firstRun: '2026-12-16T18:24:11Z', slug: 'sherlocks-last-tape-southwark-playhouse-borough-review' },
];

for (const c of CASES) {
  test(`the first window run after the review was posted files it: ${c.id}`, async () => {
    const now = Date.parse(c.firstRun);
    const allShows = [...SHOWS, ...EARLIER];
    const activeShows = ow.selectWindowShows(allShows, now);
    const lateShows = ow.selectLateWindowShows(allShows, now);
    assert.ok(activeShows.some((s) => s.id === c.id), 'show is in the opening window');

    const { outlets } = ow.windowRunOutlets({
      windowShows: activeShows, lateShows, allShows, now, skipOutlets: poller.WINDOW_SKIP_OUTLETS,
      allReviews: EARLIER.map((s) => ({ outletId: OUTLET, showId: s.id })),
      outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG,
    });
    assert.ok(outlets.includes(OUTLET), 'the window run reads the outlet');

    const item = keptAt(now).find((i) => i.url.includes(`/${c.slug}/`));
    assert.ok(item, 'the review is in the feed read');
    // confirm finds nothing: the headline alone must be enough, with no page fetch.
    const { matchedShows } = await decideFiling(item, {
      outletId: OUTLET, outletCfg: cfg, win: true, activeShows, lateShows, feedPool: activeShows,
      liveShows: allShows.filter((s) => s.status === 'open'), allShows, now, log: () => {}, confirm: async () => [],
    });
    assert.deepEqual(matchedShows.map((s) => s.id), [c.id]);
  });
}

test('a review whose slug has no "review" in it is still read', () => {
  const urls = keptAt(Date.parse('2026-12-06T20:00:00Z')).map((i) => i.url);
  assert.ok(urls.some((u) => u.includes('/sherlock-holmes-the-12-days-of-christmas/')), urls.join('\n'));
});

test('the feed is the reviews-only category, so listings and news never reach matching', () => {
  assert.ok(cfg, `${OUTLET} missing from OUTLET_STRATEGY_CONFIG`);
  assert.match(cfg.url, /theatresoutheast\.com\/category\/reviews\/feed/);
  assert.equal(cfg.reviewsOnly, true);
});
