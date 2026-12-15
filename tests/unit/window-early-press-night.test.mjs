// BRO-8190: the opening-window poller left Spring Awakening (Off-Broadway) out of its match pool on 2026-12-14
// because shows.json still carried the announced openingDate 2026-12-17 while the press night had been 12-13.
// TheaterMania's review went up at 15:00 UTC; the 16:12 window run read TheaterMania's feed (8 items) and matched
// nothing, and a hand ingest filed it at 16:19. Rule: a running show whose stored openingDate is up to
// EARLY_PRESS_NIGHT_DAYS ahead is in the window. The show record below is shows.json as of 2026-12-14 16:10 UTC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ow = require('../../scripts/lib/outlet-opening-window.js');
const { findMatchingShows } = require('../../scripts/lib/outlet-listing-helpers.js');
const poller = require('../../scripts/outlet-listing-poller.js');

const springAwakening = { id: 'spring-awakening-off-broadway-2026', title: 'Spring Awakening', category: 'off-broadway', status: 'previews', openingDate: '2026-12-17', previewsStartDate: '2026-11-27', venue: 'Studio Seaview' };
const RUN_AT = Date.parse('2026-12-14T16:12:57Z');
const HEADLINE = 'Review: Danya Taymor’s Very Nice College Production of Spring Awakening';
const SLUG = 'review-danya-taymors-very-nice-college-production-of-spring-awakening_1862001';

test('Spring Awakening replay: the 2026-12-14 16:12 window run has the show in its pool', () => {
  const pool = ow.selectWindowShows([springAwakening], RUN_AT);
  assert.deepEqual(pool.map((s) => s.id), [springAwakening.id]);
});

test('Spring Awakening replay: TheaterMania is a window outlet and its headline matches the pooled show', () => {
  assert.equal(ow.windowStrategyFor('theatermania', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG), 'wp-api');
  const pool = ow.selectWindowShows([springAwakening], RUN_AT);
  const matched = findMatchingShows(HEADLINE, SLUG, pool, '', { publishDate: '2026-12-14', nowMs: RUN_AT });
  assert.deepEqual(matched.map((s) => s.id), [springAwakening.id]);
});

test('the early allowance is bounded: running shows only, at most EARLY_PRESS_NIGHT_DAYS ahead', () => {
  const at = (opening, status = 'previews') => ({ ...springAwakening, id: `x-${opening}-${status}`, openingDate: opening, status });
  const now = Date.parse('2026-12-14T12:00:00Z');
  assert.equal(ow.EARLY_PRESS_NIGHT_DAYS, 4);
  assert.equal(ow.selectWindowShows([at('2026-12-18')], now).length, 1, '4 days ahead is in');
  assert.equal(ow.selectWindowShows([at('2026-12-19')], now).length, 0, '5 days ahead is out');
  assert.equal(ow.selectWindowShows([at('2026-12-16', 'upcoming')], now).length, 0, 'not running: out');
  assert.equal(ow.selectWindowShows([at('2026-12-16', 'closed')], now).length, 0, 'closed: out');
  // The normal 0..N day window is unchanged.
  assert.equal(ow.selectWindowShows([at('2026-12-11', 'open')], now).length, 1);
  assert.equal(ow.selectWindowShows([at('2026-12-10', 'open')], now).length, 0);
});

test('an undated show whose previews have not started stays out (the allowance needs a real stored press night)', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const undated = { ...springAwakening, id: 'undated', openingDate: null, previewsStartDate: '2026-12-16' };
  assert.equal(ow.selectWindowShows([undated], now).length, 0);
});
