/**
 * BRO-9419 class guard: the first pass kept missing Guardian reviews.
 *  - Spring Awakening (Guardian US review, 2026-12-14) is in the Guardian's theatre/musicals/off-broadway/US-culture
 *    feeds, never in /stage/rss, so the poller never saw it.
 *  - Matthew Bourne's Cinderella: headline "Matthew Bourne's sumptuous Cinderella", slug "matthew-bourne-cinderella",
 *    so the stored title never matched; the item filed to the plain Cinderella shows instead.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([])); // tests pass their own shows; never the live data/shows.json
const poller = require('./outlet-listing-poller.js');
const { findMatchingShows } = require('./lib/outlet-listing-helpers');

test('guardian reads the section feeds that carry US reviews, not just /stage/rss', () => {
  const urls = poller.configFeedUrls(poller.OUTLET_STRATEGY_CONFIG.guardian);
  for (const u of ['https://www.theguardian.com/stage/rss', 'https://www.theguardian.com/stage/theatre/rss',
    'https://www.theguardian.com/stage/musicals/rss', 'https://www.theguardian.com/stage/off-broadway/rss',
    'https://www.theguardian.com/us/culture/rss']) assert.ok(urls.includes(u), u);
});

test('the US culture feed keeps stage articles and drops film/TV', () => {
  const cfg = poller.OUTLET_STRATEGY_CONFIG.guardian;
  const entry = cfg.extraUrls.find((e) => typeof e === 'object' && /us\/culture/.test(e.url));
  const { cfg: eff } = poller.extraFeedConfig(cfg, entry);
  const items = [
    { headline: 'Spring Awakening review', url: 'https://www.theguardian.com/stage/2026/dec/14/spring-awakening-review' },
    { headline: 'A film', url: 'https://www.theguardian.com/film/2026/dec/14/some-film-review' },
  ];
  assert.deepEqual(poller.applyRssFilters(items, eff).map((i) => i.url), [items[0].url]);
});

const show = (id, title) => ({ id, title, status: 'open', category: 'off-west-end', openingDate: '2026-12-08', previewsStartDate: '2026-12-01' });
const pool = [show('cinderella-west-end-2026', 'Cinderella'), show('matthew-bournes-cinderella-off-west-end-2026', "Matthew Bourne's Cinderella")];

test("Guardian's Bourne Cinderella review files to Bourne's show only", () => {
  const ids = findMatchingShows('Matthew Bourne’s sumptuous Cinderella has Blitz spirit, Hollywood glamour and a foot fetish',
    '/stage/2026/dec/11/matthew-bourne-cinderella-blitz-hollywood-glamour-foot-fetish-sadlers-wells-london', pool, '', { publishDate: '2026-12-11' }).map((s) => s.id);
  assert.deepEqual(ids, ['matthew-bournes-cinderella-off-west-end-2026']);
});

test('a plain Cinderella review still matches the plain show', () => {
  const ids = findMatchingShows('Cinderella review: panto joy', '/stage/2026/dec/05/cinderella-review', pool, '', { publishDate: '2026-12-05' }).map((s) => s.id);
  assert.deepEqual(ids, ['cinderella-west-end-2026']);
});

test('contractions are not possessives: prose never matches "It\'s a Wonderful Life"', () => {
  const wl = [show('its-a-wonderful-life-2026', "It's a Wonderful Life")];
  assert.deepEqual(findMatchingShows('Why we call it a wonderful life', '/stage/2026/dec/05/call-it-a-wonderful-life', wl, '', { publishDate: '2026-12-05' }), []);
});

test('possessive-free form is slug-only: a headline alone does not match', () => {
  const ids = findMatchingShows('Matthew Bourne Cinderella review', '/stage/2026/dec/11/dance-review', pool.slice(1), '', { publishDate: '2026-12-11' });
  assert.deepEqual(ids, []);
});

test('extra guardian feeds never spend paid fetches', () => {
  for (const e of poller.OUTLET_STRATEGY_CONFIG.guardian.extraUrls) assert.equal(e.noPaid, true);
});
