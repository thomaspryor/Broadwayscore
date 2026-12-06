/**
 * BRO-8695: first-pass miss cards say whether outlet-listing-poller has a strategy for the outlet.
 * onceaweektheatre (and reviewsgate, redbuslondinium, theatreandtonic, londonlivinglarge before it)
 * was SERP-only when its card was filed; the card now names that likely cause up front.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const det = require('./recurrence-detector.js');

const fakePoller = {
  SKIP_OUTLETS: new Set(['broadwayworld']),
  WP_API_CONFIG: { 'everything-theatre': { apiBase: 'https://everything-theatre.co.uk/wp-json/wp/v2/posts' } },
  PER_SHOW_SERP_OUTLETS: new Set(['financialtimes']),
  OUTLET_STRATEGY_CONFIG: { onceaweektheatre: { strategy: 'rss', url: 'https://onceaweektheatre.com/feed/' } },
};
const cls = (outletId, cause = 'discovery-gap') => ({
  key: `missed-at-first-pass:off-west-end:${outletId}`, kind: 'first-pass-miss', cause, category: 'off-west-end', outletId,
  inWindow: 3, windowDays: 30, slug: `missed-at-first-pass-off-west-end-${outletId}`,
  shows: [{ title: 'Dogstar', showId: 'dogstar-off-west-end-2026', openedAt: '2026-11-09', fixedAt: '2026-11-14T16:58:00Z', via: '55cbbe52 ingest' }],
});

test('SERP-only outlet: card names the missing listing strategy and the probe command', () => {
  const line = det.firstPassCoverageLine('londontheatredirect', fakePoller);
  assert.match(line, /NO feed\/listing\/WP strategy/);
  assert.match(line, /probe-outlet-feeds\.js --outlets londontheatredirect/);
  const body = det.missCardDescription(cls('londontheatredirect'), { poller: fakePoller });
  assert.match(body, /First-pass coverage: .*NO feed/);
});

test('configured / WP / skipped outlets get the matching coverage line', () => {
  assert.match(det.firstPassCoverageLine('onceaweektheatre', fakePoller), /reads `onceaweektheatre` by rss \(https:\/\/onceaweektheatre\.com\/feed\/\)/);
  assert.match(det.firstPassCoverageLine('everything-theatre', fakePoller), /WordPress API/);
  assert.match(det.firstPassCoverageLine('broadwayworld', fakePoller), /SKIP_OUTLETS/);
  assert.match(det.firstPassCoverageLine('financialtimes', fakePoller), /once per show/);
});

test('real poller config: onceaweektheatre has a feed, financialtimes has per-show SERP', () => {
  assert.doesNotMatch(det.firstPassCoverageLine('onceaweektheatre'), /NO feed/);
  assert.match(det.firstPassCoverageLine('financialtimes'), /once per show/);
});

test('text-gap cards carry no coverage line; no BRO ids leak into the body', () => {
  const body = det.missCardDescription(cls('londontheatredirect', 'text-gap'), { poller: fakePoller });
  assert.doesNotMatch(body, /First-pass coverage/);
  assert.equal((det.missCardDescription(cls('x'), { poller: fakePoller }).match(/\bBRO-\d+\b/g) || []).length, 0);
});
