/**
 * BRO-9541: musicaltheatremusings had no listing strategy (SERP-only), so the first pass missed
 * Jack and the Beanstalk, Miss Bennet and Sherlock's Last Tape (found later by audit-aggregator-gap).
 * Fixture: live copy of https://musicaltheatremusings.co.uk/feed/ (2026-12-18).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed, itemReadsAsReview } = require('./lib/outlet-listing-helpers');
const cfg = poller.OUTLET_STRATEGY_CONFIG.musicaltheatremusings;

test('musicaltheatremusings has an rss listing strategy and is not skipped', () => {
  assert.ok(cfg, 'musicaltheatremusings missing from OUTLET_STRATEGY_CONFIG');
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /musicaltheatremusings\.co\.uk\/feed/);
  assert.equal(poller.SKIP_OUTLETS.has('musicaltheatremusings'), false);
});

test("feed fixture yields the Sherlock's Last Tape review", () => {
  assert.ok(cfg, 'missing config');
  const xml = fs.readFileSync(new URL('./fixtures/musicaltheatremusings-feed.xml', import.meta.url), 'utf8');
  const items = parseRssFeed(xml, new Date('2026-01-01'));
  const kept = poller.applyRssFilters(items, cfg).map((i) => i.url);
  assert.ok(kept.some((u) => u.includes('/sherlocks-last-tape/')), 'sherlocks-last-tape');
  assert.ok(kept.some((u) => u.includes('/jack-and-the-beanstalk')), 'jack-and-the-beanstalk');
  assert.ok(!kept.some((u) => /gift-guide|watching-from/.test(u)), 'gift guide / essay dropped');
  assert.equal(cfg.reviewsOnly, true);
  // the show-matcher files them (apostrophe + "Bennett" spelling differences included)
  const shows = [
    { id: 'sherlocks-last-tape-off-west-end-2026', title: "Sherlock's Last Tape" },
    { id: 'miss-bennet-christmas-at-pemberley-off-west-end-2026', title: 'Miss Bennet: Christmas at Pemberley' },
    { id: 'jack-and-the-beanstalk-off-west-end-2026', title: 'Jack and The Beanstalk' },
  ];
  for (const sh of shows) {
    const hit = items.filter((i) => poller.applyRssFilters([i], cfg).length && require('./lib/outlet-listing-helpers').findMatchingShows(...[i.headline, new URL(i.url).pathname].map((t) => require('./lib/outlet-item-filing.js').applyHeadlineAliases(t, cfg)), [sh], '').length);
    assert.equal(hit.length, 1, sh.id);
  }
});

// Replay of past cases through the real filing decision, at the first opening-window run after each post, with the show
// dates as shows.json had them that hour. The three missed shows, then the two a " at "-only filter dropped, then
// what must never be filed.
const ow = require('./lib/outlet-opening-window.js');
const { decideFiling } = require('./lib/outlet-item-filing.js');
const show = (id, title, venue, category, dates, more = {}) => ({ id, title, venue, category, market: category === 'broadway' ? 'broadway' : 'west-end', status: 'open', openingDate: null, previewsStartDate: null, ...dates, ...more });
const JACK = show('jack-and-the-beanstalk-off-west-end-2026', 'Jack and The Beanstalk', 'Hackney Empire', 'off-west-end', { previewsStartDate: '2026-11-21', openingDate: '2026-12-03' });
const BENNET = show('miss-bennet-christmas-at-pemberley-off-west-end-2026', 'Miss Bennet: Christmas at Pemberley', 'Park Theatre', 'off-west-end', { previewsStartDate: '2026-12-02' }, { status: 'previews' });
const SHERLOCK = show('sherlocks-last-tape-off-west-end-2026', "Sherlock's Last Tape", 'Southwark Playhouse', 'off-west-end', { previewsStartDate: '2026-12-10' });
const SOPHIE = show('sophies-surprise-christmas-party-off-west-end-2026', "Sophie's Surprise Christmas Party", 'Underbelly Boulevard', 'off-west-end', { previewsStartDate: '2026-11-13', openingDate: '2026-11-18' });
const LARSON = show('the-jonathan-larson-project-off-west-end-2026', 'The Jonathan Larson Project', 'Southwark Playhouse', 'off-west-end', { previewsStartDate: '2026-07-09', openingDate: '2026-07-13' });
const CHILL = show('be-more-chill-off-west-end-2026', 'Be More Chill', 'The Other Palace', 'off-west-end', { previewsStartDate: '2026-10-10', openingDate: '2026-10-20' });
const ALADDIN = show('aladdin-2014', 'Aladdin', 'New Amsterdam Theatre', 'broadway', { openingDate: '2014-03-20' });
const LION = show('the-lion-king-west-end-2021', 'The Lion King', 'Lyceum Theatre', 'west-end', { openingDate: '2021-07-29' });

async function file(s, headline, slug, postedAt, runAt, { win = true, page = null } = {}) {
  const now = Date.parse(runAt);
  const xml = `<rss><channel><item><title>${headline}</title><link>https://musicaltheatremusings.co.uk/${slug}/</link><pubDate>${new Date(postedAt).toUTCString()}</pubDate></item></channel></rss>`;
  const items = poller.applyRssFilters(poller.rssItemsInWindow(xml, cfg, new Date(now - 7 * 864e5), now), cfg);
  const activeShows = win ? ow.selectWindowShows([s], now) : [s];
  let pagesRead = 0;
  const filed = [];
  for (const item of items) {
    const r = await decideFiling(item, { outletId: 'musicaltheatremusings', outletCfg: cfg, win, activeShows, feedPool: activeShows, liveShows: [s], allShows: [s], now, log: () => {},
      confirm: (url, candidates, { lateOnly, ...o }) => { pagesRead++; return poller.confirmOnPage(url, candidates, { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }, { ...o, fetcher: async () => page }); } });
    filed.push(...r.matchedShows.map((m) => m.id));
  }
  return { filed, pagesRead };
}

for (const [s, headline, slug, postedAt, runAt] of [
  [JACK, 'Jack and The Beanstalk at Hackney Empire', 'jack-and-the-beanstalk-hackney-empire', '2026-12-04T20:56:12Z', '2026-12-05T02:54:26Z'],
  [BENNET, 'Miss Bennett: Christmas at Pemberley', 'miss-bennett-christmas-at-pemberley', '2026-12-09T13:32:19Z', '2026-12-09T14:44:03Z'],
  [SHERLOCK, 'Sherlock&#8217;s Last Tape at Southwark Playhouse Borough', 'sherlocks-last-tape', '2026-12-16T12:43:41Z', '2026-12-16T12:54:34Z'],
  [LARSON, 'The Jonathan Larson Project &#8211; Southwark Playhouse', 'the-jonathan-larson-project', '2026-07-15T15:55:13Z', '2026-07-15T18:00:00Z'],
]) {
  test(`first window run after the post files ${s.id} once its page names the house`, async () => {
    const page = `<html><body><h1>${s.title}</h1><p>${s.title} is on at ${s.venue}.</p></body></html>`;
    assert.deepEqual(await file(s, headline, slug, postedAt, runAt, { page }), { filed: [s.id], pagesRead: 1 });
  });
}

test('a bare title is read, and filed when the page names the house', async () => {
  const page = `<html><body><h1>${SOPHIE.title}</h1><p>${SOPHIE.title} is on at ${SOPHIE.venue}.</p></body></html>`;
  assert.deepEqual(await file(SOPHIE, 'Sophie&#8217;s Surprise Christmas Party', 'sophies-surprise-christmas-party', '2026-11-19T18:01:00Z', '2026-11-19T21:00:00Z', { page }), { filed: [SOPHIE.id], pagesRead: 1 });
});

test('interviews, cast news and recordings are never filed', async () => {
  const page = `<html><body><p>${SHERLOCK.title} at ${SHERLOCK.venue}.</p></body></html>`;
  for (const headline of ['Interview with Jane Doe &#8211; Sherlock&#8217;s Last Tape', 'Cast announced for Sherlock&#8217;s Last Tape &#8211; Southwark Playhouse', 'Sherlock&#8217;s Last Tape &#8211; Original Cast Recording']) {
    assert.deepEqual((await file(SHERLOCK, headline, 'x', '2026-12-16T12:00:00Z', '2026-12-16T13:00:00Z', { page })).filed, [], headline);
  }
});

test('an amateur staging of a running title is not filed', async () => {
  const page = '<html><body><h1>Be More Chill By Sedos</h1><p>Be More Chill at the Bridewell Theatre.</p></body></html>';
  assert.deepEqual(await file(CHILL, 'Be More Chill By Sedos', 'be-more-chill-sedos', '2026-10-22T12:00:00Z', '2026-10-22T14:00:00Z', { page }), { filed: [], pagesRead: 1 });
});

test('a UK panto is never filed to Broadway, nor an exhibition to a musical', async () => {
  // A page that would confirm: only the market limit and the headline filter stand between these and filing.
  const page = (s) => `<html><body><p>${s.title} is on at ${s.venue}.</p></body></html>`;
  assert.deepEqual(await file(ALADDIN, 'Aladdin at Floral Pavillion', 'aladdin-at-floral-pavillion', '2026-12-12T16:17:33Z', '2026-12-14T02:30:00Z', { win: false, page: page(ALADDIN) }), { filed: [], pagesRead: 0 });
  assert.deepEqual(await file(LION, 'Disney&#8217;s The Lion King Exhibition at London Zoo', 'the-lion-king-exhibition-at-london-zoo', '2026-06-11T21:54:00Z', '2026-06-12T11:00:00Z', { win: false, page: page(LION) }), { filed: [], pagesRead: 0 });
});
