/**
 * BRO-10444: NYT files opera reviews under /arts/music/, which the first pass never read. The Music feed is now a side
 * feed of nytimes. It is mostly concerts and albums, so its items may only be filed to opera productions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
const require = createRequire(import.meta.url);
const https = require('https');
const { useShowsFixture } = require('./lib/shows-json-fixture');
const poller = require('./outlet-listing-poller.js');
const { decideFiling } = require('./lib/outlet-item-filing');
const { reconcileFeedItems } = require('./lib/outlet-feed-reconcile');
const { showsForItem } = require('./lib/side-feed-pool');
const cfg = poller.OUTLET_STRATEGY_CONFIG.nytimes;
const side = cfg.extraUrls[0];
const NOW = Date.parse('2026-11-20T12:00:00Z');

const show = (id, title, type, venue, openingDate) => ({ id, title, type, venue, openingDate, status: 'open', category: 'off-broadway', market: 'off-broadway' });
const SHOWS = [
  show('jenufa-off-broadway-2026', 'Jenůfa', 'opera', 'Metropolitan Opera House', '2026-11-16'),
  show('lincoln-in-the-bardo-off-broadway-2026', 'Lincoln in the Bardo', 'opera', 'Metropolitan Opera House', '2026-11-15'),
  show('tosca-off-broadway-2026', 'Tosca', 'opera', 'Metropolitan Opera House', '2026-11-14'),
  // Same words as concert programmes, but not operas.
  show('resurrection-off-broadway-2026', 'Resurrection', 'play', 'Lincoln Center', '2026-11-14'),
  show('carousel-off-broadway-2026', 'Carousel', 'musical', 'New York City Center', '2026-11-14'),
];
process.on('exit', useShowsFixture(SHOWS));

const file = (item) => decideFiling(item, {
  outletId: 'nytimes', outletCfg: cfg, feedPool: SHOWS, liveShows: SHOWS, allShows: SHOWS, now: NOW, log: () => {},
  readPage: async () => null, holdShow: () => {},
});
const musicItem = (headline, url) => ({ headline, url, publishDate: '2026-11-17T08:00:00Z', description: '', showTypes: side.showTypes });
const ids = async (item) => (await file(item)).matchedShows.map((s) => s.id);

const DROPPED = [
  ['Review: A Fierce ‘Jenufa’ at the Met Opera', 'https://www.nytimes.com/2026/11/17/arts/music/review-jenufa-metropolitan-opera-asmik-grigorian.html', 'jenufa-off-broadway-2026'],
  ['Review: ‘Lincoln in the Bardo’ Arrives at the Met', 'https://www.nytimes.com/2026/11/17/arts/music/lincoln-in-the-bardo-met-opera-review.html', 'lincoln-in-the-bardo-off-broadway-2026'],
  ['Review: A Night of ‘Tosca’ at the Met and the Philharmonic', 'https://www.nytimes.com/2026/11/16/arts/music/tosca-met-opera-new-york-philharmonic.html', 'tosca-off-broadway-2026'],
];

test('the three dropped opera reviews are read from the Music feed and filed to their operas', async () => {
  for (const [headline, url, id] of DROPPED) {
    assert.equal(poller.applyRssFilters([{ headline, url }], { ...cfg, urlFilter: side.urlFilter }).length, 1, url);
    assert.deepEqual(await ids(musicItem(headline, url)), [id], headline);
  }
});

test('concert reviews are not filed to a play or musical that shares their words', async () => {
  const concerts = [
    ['Review: Mahler’s ‘Resurrection’ Shakes Geffen Hall', 'https://www.nytimes.com/2026/11/17/arts/music/resurrection-review-philharmonic.html'],
    ['Review: A ‘Carousel’ Waltz Opens the Orchestra’s Season', 'https://www.nytimes.com/2026/11/17/arts/music/carousel-review-carnegie-hall.html'],
    ['Review: A Pianist Returns to Carnegie Hall', 'https://www.nytimes.com/2026/11/17/arts/music/piano-recital-review.html'],
  ];
  for (const [headline, url] of concerts) assert.deepEqual(await ids(musicItem(headline, url)), [], headline);
});

test('the same opera staged elsewhere, in concert or on disc is not filed to the Met', async () => {
  const elsewhere = [
    ['Review: At the Royal Opera, a Bleak ‘Tosca’', 'https://www.nytimes.com/2026/11/17/arts/music/tosca-review-london.html'],
    ['Review: ‘Tosca’ at the Salzburg Festival', 'https://www.nytimes.com/2026/11/17/arts/music/tosca-salzburg-review.html'],
    ['Review: The Philharmonic Plays ‘Tosca’ at Geffen Hall', 'https://www.nytimes.com/2026/11/17/arts/music/tosca-philharmonic-review.html'],
    ['Review: A New Recording of ‘Tosca’', 'https://www.nytimes.com/2026/11/17/arts/music/tosca-recording-review.html'],
  ];
  for (const [headline, url] of elsewhere) assert.deepEqual(await ids(musicItem(headline, url)), [], headline);
});

test('feed reconcile applies the same rule: a concert review is not a gap on a musical, the opera review is a gap on its opera', () => {
  const run = (item) => reconcileFeedItems({
    activeShows: SHOWS, targetShows: SHOWS, items: [{ outletId: 'nytimes', ...item }], nowMs: NOW,
  }).gaps.map((g) => g.showId);
  assert.deepEqual(run(musicItem('Review: A ‘Carousel’ Waltz', 'https://www.nytimes.com/2026/11/17/arts/music/carousel-review.html')), []);
  assert.deepEqual(run(musicItem(DROPPED[0][0], DROPPED[0][1])), ['jenufa-off-broadway-2026']);
});

test('the narrowing is what stops them: the same headline from the theater feed still matches the play', async () => {
  const item = musicItem('Review: Mahler’s ‘Resurrection’ Shakes Geffen Hall', 'https://www.nytimes.com/2026/11/17/theater/resurrection-review.html');
  delete item.showTypes;
  assert.deepEqual(await ids(item), ['resurrection-off-broadway-2026']);
});

test('the Music feed is free only, and its albums and news are dropped by the review label', () => {
  assert.equal(side.noPaid, true);
  assert.deepEqual(side.showTypes, ['opera']);
  const news = [{ headline: 'Louie Pérez, Co-Founder of Los Lobos, Dies at 73', url: 'https://www.nytimes.com/2026/12/31/arts/music/louie-perez-dead.html' }];
  assert.equal(poller.applyRssFilters(news, { ...cfg, urlFilter: side.urlFilter }).length, 0);
});

test('the house can be written "the Met’s"; a Met Museum concert and the word "here" name no opera house', () => {
  const at = (headline, shows = SHOWS) => showsForItem(shows, musicItem(headline, 'https://www.nytimes.com/2026/11/17/arts/music/x-review.html')).map((s) => s.id);
  assert.ok(at('Review: The Met’s New ‘Tosca’').includes('tosca-off-broadway-2026'));
  const slugOnly = { ...musicItem('Review: A Bold New Staging', 'https://www.nytimes.com/2026/11/17/arts/music/review-metropolitan-operas-new-tosca.html') };
  assert.ok(showsForItem(SHOWS, slugOnly).length > 0, 'possessive slug');
  assert.ok(showsForItem(SHOWS, { ...musicItem('Review: A Bold Tosca', 'https://www.nytimes.com/2026/11/17/arts/music/tosca.html'), description: 'The Met Opera’s new staging.' }).length > 0, 'standfirst');
  assert.deepEqual(at('Review: ‘Tosca’ Treasures at the Met Museum'), []);
  assert.deepEqual(at('Review: ‘Tosca’ Comes Here at Last', [show('tosca-here', 'Tosca', 'opera', 'HERE', '2026-11-14')]), []);
});

test('fetch path: fetchViaRss tags music-feed items with showTypes and leaves theater items alone', async (t) => {
  const xml = (url) => `<?xml version="1.0"?><rss><channel><item><title>Review: x</title><link>${url}</link><pubDate>Tue, 17 Nov 2026 08:00:00 GMT</pubDate></item></channel></rss>`;
  const theater = 'https://www.nytimes.com/2026/11/17/theater/x-review.html';
  t.mock.method(https, 'get', (opts, onRes) => {
    const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, resume() {} });
    process.nextTick(() => {
      onRes(res);
      res.emit('data', Buffer.from(xml(String(opts.path).includes('Music.xml') ? DROPPED[0][1] : theater)));
      res.emit('end');
    });
    return Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {}, end() {} });
  });
  const items = await poller.fetchViaRss('nytimes', cfg, new Date('2026-11-01'), { proxyRetry: false });
  const byUrl = Object.fromEntries(items.map((i) => [i.url, i.showTypes]));
  assert.deepEqual(byUrl, { [theater]: undefined, [DROPPED[0][1]]: ['opera'] });
});
