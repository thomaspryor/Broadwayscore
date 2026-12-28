// BRO-9748: Time Out NY's reviews index links some reviews as the show's bare page. Those are kept, but filed only
// for a Broadway/Off-Broadway show near its opening whose page carries a review signed by a critic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// A temp shows.json: the matcher reads it, and a bot data commit must not be able to turn this test red.
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'slam-frank-off-broadway-2026', title: 'Slam Frank', venue: 'Orpheum Theater', status: 'open', category: 'off-broadway', openingDate: '2026-10-04' }]));
const poller = require('../../scripts/outlet-listing-poller.js');
const { decideFiling, htmlHasBylinedReview } = require('../../scripts/lib/outlet-item-filing.js');

const cfg = poller.OUTLET_STRATEGY_CONFIG.timeout;
const URL = 'https://www.timeout.com/newyork/theater/slam-frank';
const now = Date.parse('2026-10-06T12:00:00Z');
const show = (o = {}) => ({ id: 'slam-frank-off-broadway-2026', title: 'Slam Frank', venue: 'Orpheum Theater', status: 'open', category: 'off-broadway', openingDate: '2026-10-04', previewsStartDate: '2026-09-10', ...o });
// The shape of a real Time Out page: unreviewed show pages have the same Review block, with no author.
const page = (author, date = '2026-09-24') => `<html><head><title>Slam Frank | Orpheum Theater | Theater in New York</title><script type="application/ld+json">${JSON.stringify({ '@type': 'Review', headline: 'Slam Frank | Orpheum Theater', datePublished: `${date}T21:00:00Z`, ...(author ? { author: { '@type': 'Person', name: author } } : {}) })}</script></head><body><h1>Slam Frank</h1><p>${'Slam Frank at the Orpheum Theater is a musical that runs here. '.repeat(60)}</p></body></html>`;

async function run(html, s = show(), url = URL, { item = {}, cache = null } = {}) {
  const stats = { fetched: 0, overBudget: 0, failed: 0, confirmed: 0, unconfirmed: 0 };
  const r = await decideFiling({ url, headline: 'Slam Frank', publishDate: null, ...item }, {
    outletId: 'timeout', outletCfg: cfg, feedPool: [s], censusShows: [s], liveShows: [s], allShows: [s], now, log: () => {},
    confirm: (u, c, o) => poller.confirmOnPage(u, c, stats, { ...o, unconfirmedCache: cache, fetcher: async () => html }),
  });
  return { ids: r.matchedShows.map((m) => m.id), fetched: stats.fetched };
}

test('the index keeps a bare show page; the hub and the index page itself do not', () => {
  assert.ok(cfg.urlFilter.test(URL));
  assert.ok(!cfg.extraUrls[0].urlFilter.test(URL));
  assert.ok(!cfg.urlFilter.test('https://www.timeout.com/newyork/theater/new-york-theater-and-broadway-reviews'));
});

test('slam-frank: a bylined review on the bare page is filed', async () => {
  assert.deepEqual((await run(page('Adam Feldman'))).ids, ['slam-frank-off-broadway-2026']);
});

test('a listing page with no critic is not filed', async () => {
  assert.deepEqual((await run(page(null))).ids, []);
  assert.equal(htmlHasBylinedReview(page(null)), false);
});

test('tour, regional, long-running, closed and undated shows are never fetched', async () => {
  for (const o of [{ category: 'tour' }, { category: 'regional' }, { openingDate: '2011-03-24' }, { status: 'closed' }, { openingDate: null }]) {
    assert.deepEqual(await run(page('Adam Feldman'), show(o)), { ids: [], fetched: 0 }, JSON.stringify(o));
  }
});

test('a -review slug files as before, with no page fetch', async () => {
  const r = await run(page(null), show({ openingDate: '2026-10-04' }), 'https://www.timeout.com/newyork/theater/slam-frank-review');
  assert.deepEqual(r, { ids: ['slam-frank-off-broadway-2026'], fetched: 0 });
});

test('an unreviewed page is not cached; a review dated outside the run is held one day', async () => {
  const cache = {};
  await run(page(null), show(), URL, { cache });
  assert.deepEqual(Object.keys(cache), []);
  assert.deepEqual((await run(page('Adam Feldman', '2019-01-01'), show(), URL, { cache })).ids, []);
  assert.equal(Object.keys(cache).length, 1);
  assert.ok(Object.keys(cache)[0].endsWith('|*unreadable*'), 'held under the one-day key');
});

test('a census item keeps its old rule: a late gap on a long-open show is still read', async () => {
  const r = await run(page('Adam Feldman'), show({ openingDate: '2026-08-01' }), URL, { item: { viaCensus: true } });
  assert.equal(r.fetched, 1);
});
