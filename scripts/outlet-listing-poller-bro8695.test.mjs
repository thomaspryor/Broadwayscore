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
