// BRO-9536: hidden rows (explainExclusion noTextOrScoreSignal / unverifiableWebSearchRow) are
// open gaps in the nightly candidate pool (BRO-9329 routing), and get a strategy when a route
// exists. Phantoms (dead url, no archive; fabricated; flagged wrong) stay closed.
// Real-data census 2026-12-17: 904 hidden rows; 677 open (all in the pool), 211 with a strategy
// tonight (REFETCH_FREE 64, ARCHIVE 23, URL_FIND 114, PAID_FETCH 10); 227 closed.
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { classifyTextGap } = require('./text-gap-classify.js');
const { selectStrategy } = require('./gap-strategy-table.js');

const NOW = Date.parse('2026-12-17T00:00:00Z');
const stub = (over = {}) => ({
  showId: 'x-2026', outletId: 'example', criticName: 'A Critic', url: 'https://example.com/review',
  fullText: '', contentTier: 'stub', textFetchedAt: null, ...over,
});
const legacy = (over = {}) => stub({ source: 'web-search', contentTier: 'excerpt', bwwExcerpt: 'A fine evening.', ...over });
const classify = (r) => classifyTextGap(r, null, { nowMs: NOW });
const route = (g, hasUrl) => selectStrategy({ gapClass: g.gapClass, hasUrl, hasAdapter: false, recency: g.recency, showAgeDays: 400 });

test('noTextOrScoreSignal with a url is an open gap that gets a route', () => {
  const g = classify(stub());
  assert.equal(g.exclusionRule, 'noTextOrScoreSignal');
  assert.equal(g.open, true);
  assert.ok(route(g, true).strategy, `no route for ${g.gapClass}`);
});

test('unverifiableWebSearchRow with a url is an open gap that gets a route', () => {
  const g = classify(legacy());
  assert.equal(g.exclusionRule, 'unverifiableWebSearchRow');
  assert.equal(g.open, true);
  assert.ok(route(g, true).strategy, `no route for ${g.gapClass}`);
});

test('hidden row with no url is still open and URL_FIND can look for it', () => {
  for (const r of [stub({ url: null }), legacy({ url: null })]) {
    const g = classify(r);
    assert.equal(g.open, true);
    assert.equal(route(g, false).strategy, 'URL_FIND');
  }
});

test('phantoms stay closed: fabricated entries and flagged wrong-show/production rows', () => {
  assert.equal(classify(legacy({ fabricatedEntry: true })).open, true); // url hunt, not closed
  assert.equal(classify(stub({ wrongShow: true })).open, false);
  assert.equal(classify(stub({ wrongProduction: true })).open, false);
});
