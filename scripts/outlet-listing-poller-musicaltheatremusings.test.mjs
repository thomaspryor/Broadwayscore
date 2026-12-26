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
    const hit = items.filter((i) => poller.applyRssFilters([i], cfg).length && require('./lib/outlet-listing-helpers').findMatchingShows(...[i.headline, new URL(i.url).pathname].map((t) => cfg.headlineAliases.reduce((x, [re, to]) => x.replace(re, to), t)), [sh], '').length);
    assert.equal(hit.length, 1, sh.id);
  }
});
