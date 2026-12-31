// BRO-9494: the first pass kept missing New York Theatre Guide reviews (Tristan & Yseult 2026-11-06,
// It's A Wonderful Life 2026-11-23, Spring Awakening 2026-12-14). Replays each case at the moment NYTG posted:
// the show must be in the window pool, nytg must be a window outlet, the real slug must match only that show,
// and the listing read must go deeper than the newest 10 reviews per list.
// Replay 2026-12-31: that was not enough for Spring Awakening. Its nytg--unknown.json slot held a 2017 review of another
// production (flagged), so the matched review was refused (flagged-filename-collision). The last tests replay that write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
// The writer's critic guard reads the registry: point it at an empty fixture, never the live file (set before any require).
const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9494-registry-'));
process.on('exit', () => fs.rmSync(registryDir, { recursive: true, force: true }));
process.env.BSC_CRITIC_REGISTRY_PATH = path.join(registryDir, 'critic-registry.json');
fs.writeFileSync(process.env.BSC_CRITIC_REGISTRY_PATH, JSON.stringify({ critics: {} }));
const ow = require('../../scripts/lib/outlet-opening-window.js');
const { findMatchingShows, preferNamedMarket, collisionBylineRetry } = require('../../scripts/lib/outlet-listing-helpers.js');
const poller = require('../../scripts/outlet-listing-poller.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');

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

// Spring Awakening, 2026-12-14: the real listing url + headline, the real held slot, the page's own date/byline markup.
const SA = { ...CASES[2].show, venue: 'Studio Seaview', market: 'broadway', cast: [], creativeTeam: [] };
const SA_URL = 'https://newyorktheatreguide.com/reviews/spring-awakening-off-broadway-review';
const SA_HEADLINE = "'Spring Awakening' Off-Broadway review \u2014 not your mama-who-bore-me's revival";
const saPage = ({ date = '2026-12-14', house = 'Studio Seaview' } = {}) => `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"NewsArticle","author":{"@type":"Person","name":"Gillian Russo"},"headline":"Spring Awakening","datePublished":"${date}T15:00:10.850Z"}]}</script><meta content="${date}" property="article:published_time"/><meta content="Gillian Russo" property="article:author"/></head><body><h1>Spring Awakening</h1><p>Spring Awakening is at ${house}. ${'The revival sings. '.repeat(40)}</p></body></html>`;
async function replayCollision(t, { show = SA, headline = SA_HEADLINE, page = saPage() } = {}) {
  const dir = makeTmpDir(t, 'bro9494-');
  fs.mkdirSync(path.join(dir, show.id));
  fs.writeFileSync(path.join(dir, show.id, 'nytg--unknown.json'), JSON.stringify({
    showId: show.id, outletId: 'nytg', outlet: 'New York Theatre Guide', criticName: 'Unknown',
    url: 'https://www.newyorktheatreguide.com/reviews/spring-awakening-0', publishDate: '2017-09-22', wrongProduction: true, rejectionReason: 'wrong_production',
  }));
  const write = (critic, date) => createOrMergeReviewFile(show.id, {
    outletId: 'nytg', outlet: 'New York Theatre Guide', criticName: critic, url: SA_URL, source: 'outlet-listing-poller', publishDate: date || null, fields: { publishDate: date || null },
  }, { reviewTextsDir: dir, knownShowIds: new Set([show.id]), show, dryRun: true });
  let fetched = 0;
  const first = write('Unknown');
  const retry = await collisionBylineRetry({
    show, url: SA_URL, headline, outletId: 'nytg', publishDate: undefined,
    fetchHtml: async () => { fetched++; return page; },
    slotCritic: (name) => poller.stubCriticName(show.id, 'nytg', name, SA_URL, dir), write,
  });
  return { first, retry, fetched };
}

test('Spring Awakening: a flagged 2017 review in the nytg slot no longer blocks the real one', async (t) => {
  const { first, retry } = await replayCollision(t);
  assert.equal(first.reason, 'flagged-filename-collision'); // the miss
  assert.equal(retry.retried, true, JSON.stringify(retry));
  assert.equal(retry.criticName, 'Gillian Russo');
  assert.equal(retry.result.action, 'new');
  assert.equal(path.basename(retry.result.filepath), 'nytg--gillian-russo.json');
  assert.equal(retry.result.record.publishDate, '2026-12-14'); // the listing is undated: the page's date is filed
});

test('the market headline alone never files: the page must be dated in the run and name the house or a credit', async (t) => {
  assert.equal((await replayCollision(t, { page: saPage({ date: '2017-09-22' }) })).retry.reason, 'not-dated-in-run');
  assert.equal((await replayCollision(t, { page: saPage({ house: 'another house' }) })).retry.reason, 'page-not-confirmed');
});

test('another market, another title or no market word is refused without reading the page', async (t) => {
  for (const headline of ["'Spring Awakening' Broadway review \u2014 back again", "'Spring Awakening Again' Off-Broadway review", "'Spring Awakening' review"]) {
    const { retry, fetched } = await replayCollision(t, { headline });
    assert.deepEqual([retry.retried, retry.reason, fetched], [false, 'not-title-at-venue', 0], headline);
  }
});
