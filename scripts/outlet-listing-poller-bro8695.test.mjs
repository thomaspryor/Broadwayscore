/**
 * BRO-8695: onceaweektheatre had no listing strategy (SERP-only), so the first pass missed
 * Dogstar, Relative Motion and Are You Even Indian? (all found days later by audit-aggregator-gap).
 * Fixtures: trimmed live feed (2026-12-02, titles/links/dates only) + the shows copied from shows.json.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture: withShowsFixture } = require('./lib/shows-json-fixture.js');
const shows = JSON.parse(fs.readFileSync(new URL('./fixtures/bro8695-shows.json', import.meta.url), 'utf8'));
process.on('exit', withShowsFixture(shows));
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed, findMatchingShows, findPageConfirmCandidates } = require('./lib/outlet-listing-helpers');

const feed = (name) => parseRssFeed(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'), new Date('2026-01-01'));
const slugOf = (u) => new URL(u).pathname.split('/').filter(Boolean).pop() || '';
const idOf = (m) => m.id || m.showId || (m.show && m.show.id);

/** The shows the poller would file or page-confirm for one feed item (same two calls it makes). */
function reachable(item, cfg) {
  const matched = findMatchingShows(item.headline, slugOf(item.url), shows);
  const cands = findPageConfirmCandidates(item, shows, { alreadyMatched: matched });
  return { filed: matched.map(idOf), confirm: cands.map((c) => c.show.id) };
}

test('onceaweektheatre has an rss listing strategy on its WordPress feed', () => {
  const cfg = poller.OUTLET_STRATEGY_CONFIG.onceaweektheatre;
  assert.ok(cfg, 'onceaweektheatre missing from OUTLET_STRATEGY_CONFIG (SERP-only = skipped by the opening-window runs)');
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /onceaweektheatre\.com\/feed\/?$/);
  assert.equal(poller.SKIP_OUTLETS.has('onceaweektheatre'), false);
});

test('onceaweektheatre feed reaches the three missed Off-West End shows', () => {
  const cfg = poller.OUTLET_STRATEGY_CONFIG.onceaweektheatre;
  assert.ok(cfg, 'onceaweektheatre missing from OUTLET_STRATEGY_CONFIG');
  const items = poller.applyRssFilters(feed('onceaweektheatre-feed.xml'), cfg);
  const want = {
    'dogstar-off-west-end-2026': 'dogstar-at-the-hampstead-theatre',
    'relative-motion-off-west-end-2026': 'relative-motion-at-the-southwark-playhouse',
    'are-you-even-indian-off-west-end-2026': 'are-you-even-indian-at-the-riverside-studios',
  };
  for (const [id, slug] of Object.entries(want)) {
    const item = items.find((i) => i.url.includes(slug));
    assert.ok(item, `${slug} not in the filtered feed`);
    const r = reachable(item, cfg);
    assert.ok(r.filed.includes(id) || r.confirm.includes(id), `${id} unreachable from "${item.headline}" (${JSON.stringify(r)})`);
  }
});

// Second half of the gap (2026-12-24): the critic backdates posts. Cloud 9 (post id 9441) appeared after the Dec 8 post
// (id 9438) dated 2026-11-29; Rent (9412) after Dogstar (9402) dated 2026-10-31. The 7-day cut on the stamped date hid both.
// Fixture: the live feed of 2026-12-24 (titles/links/dates only). "Now" is fixed to that day.
const { decideFiling } = require('./lib/outlet-item-filing');
const NOW = Date.parse('2026-12-24T12:00:00Z');
const CUTOFF = new Date(NOW - 7 * 864e5); // the daily run's lookback
const live = fs.readFileSync(new URL('./fixtures/onceaweektheatre-feed-2026-12-24.xml', import.meta.url), 'utf8');
const itemFor = (slug) => poller.rssItemsInWindow(live, poller.OUTLET_STRATEGY_CONFIG.onceaweektheatre, CUTOFF, NOW).find((i) => i.url.includes(slug));
const file = async (item, pool = shows) => {
  const liveShows = pool.filter((s) => s.status === 'open' || s.status === 'previews');
  const r = await decideFiling(item, {
    outletId: 'onceaweektheatre', outletCfg: poller.OUTLET_STRATEGY_CONFIG.onceaweektheatre,
    feedPool: liveShows, activeShows: liveShows, liveShows, allShows: pool, now: NOW, log: () => {}, confirm: async () => [],
  });
  return r.matchedShows.map((s) => s.id);
};

test('a backdated post is read and filed by the daily run (Cloud 9)', async () => {
  const item = itemFor('cloud-9-at-the-national-theatre');
  assert.ok(item, 'Cloud 9 (dated 25 days back) was dropped by the lookback cut');
  assert.deepEqual(await file(item), ['cloud-9-west-end-2026']);
});

test('a one-word title at a renamed house is filed (Rent at the Tom Stoppard, filed as Duke of York\'s)', async () => {
  const item = itemFor('rent-at-the-tom-stoppard-theatre');
  assert.ok(item, 'Rent was dropped by the lookback cut');
  assert.deepEqual(await file(item), ['rent-west-end-2026']);
});

test('an item past the lookback is never filed to a show that had not started when it is dated', async () => {
  const item = itemFor('cloud-9-at-the-national-theatre');
  const later = shows.map((s) => (s.id === 'cloud-9-west-end-2026' ? { ...s, previewsStartDate: '2026-12-15', openingDate: '2026-12-20' } : s));
  assert.equal(item.pastLookback, true);
  assert.deepEqual(await file(item, later), []);
});

test('a feed without lookbackDays keeps the run cutoff', () => {
  assert.equal(poller.rssItemsInWindow(live, {}, CUTOFF, NOW).length, 0);
  assert.equal(poller.rssItemsInWindow(live, {}, new Date('2026-12-01'), NOW).some((i) => i.pastLookback), false);
});

test('a past-lookback item dated days before a known first preview is not filed (return engagement)', async () => {
  const item = itemFor('cloud-9-at-the-national-theatre'); // dated 2026-11-29
  const back = shows.map((s) => (s.id === 'cloud-9-west-end-2026' ? { ...s, previewsStartDate: '2026-12-01', openingDate: '2026-12-04' } : s));
  assert.deepEqual(await file(item, back), []);
});

test('the longer read also offers shows that closed since, for a page check', async () => {
  const ow = require('./lib/outlet-opening-window');
  const cfg = poller.OUTLET_STRATEGY_CONFIG.onceaweektheatre;
  const closed = shows.map((s) => (s.id === 'are-you-even-indian-off-west-end-2026' ? { ...s, status: 'closed', closingDate: '2026-11-29' } : s));
  const active = closed.filter((s) => s.status === 'open' || s.status === 'previews');
  const id = 'are-you-even-indian-off-west-end-2026';
  assert.equal(ow.dailyFeedPool(active, closed, CUTOFF).some((s) => s.id === id), false, 'premise: the 7-day pool has dropped it');
  const feedPool = ow.dailyFeedPool(active, closed, poller.outletCutoff(cfg, CUTOFF, NOW));
  const offered = [];
  await decideFiling(itemFor('are-you-even-indian'), {
    outletId: 'onceaweektheatre', outletCfg: cfg, feedPool, activeShows: active, liveShows: active, allShows: closed, now: NOW, log: () => {},
    confirm: async (_u, c) => { offered.push(...c.map((x) => x.show.id)); return []; },
  });
  assert.deepEqual(offered, [id]);
  // The poller's loop must hand decideFiling that pool (it lives in main(), so it is read from the source).
  assert.match(fs.readFileSync(new URL('./outlet-listing-poller.js', import.meta.url), 'utf8'), /feedPool: outletPool,/);
});

test('a reused house name proves nothing (the Gielgud was the Globe until 1994); a closed show without a closing date keeps the 21-day tail', () => {
  const { headlineIsTitleAtVenue, venueHeadlineMatches } = require('./lib/outlet-listing-helpers');
  const lear = { id: 'lear', title: 'Lear', venue: 'Gielgud Theatre', category: 'west-end', market: 'west-end', status: 'open', openingDate: '2026-10-08' };
  assert.equal(headlineIsTitleAtVenue('Lear – Globe Theatre', lear), false);
  assert.equal(headlineIsTitleAtVenue('Lear – Gielgud Theatre', lear), true);
  const hit = (show) => venueHeadlineMatches('Lear – Gielgud Theatre', [show], '2026-12-20').length;
  assert.equal(hit(lear), 1);
  assert.equal(hit({ ...lear, status: 'closed' }), 0);
  assert.equal(hit({ ...lear, status: 'closed', closingDate: '2026-12-15' }), 1);
});
