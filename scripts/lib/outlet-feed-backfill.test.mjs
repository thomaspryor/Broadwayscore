// LIVE-DATA-LANE: checks the committed feed ledger against the poller config, so it runs in check-corpus-drift.yml, not the blocking batch
// BRO-9575 class guard: every feed host the outlet-listing poller reads has a recorded backfill (see outlet-feed-backfill.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const poller = require('../outlet-listing-poller.js');
const L = require('./outlet-feed-backfill.js');

// separate maps: an outlet id in both must not hide one map's feeds (ship-check BRO-9575)
const configs = {};
for (const [k, v] of Object.entries(poller.OUTLET_STRATEGY_CONFIG)) configs[k] = v;
for (const [k, v] of Object.entries(poller.WP_API_CONFIG)) configs[configs[k] ? `${k}#wp` : k] = v;

test('every poller feed host has a backfill ledger row', () => {
  const { missing, malformed } = L.ledgerProblems(configs, L.loadLedger());
  assert.deepEqual(missing, [], 'add each to data/audit/outlet-feed-backfill.json after backfilling its history (census source or lookback run)');
  assert.deepEqual(malformed, []);
});

test('a newly added feed or extraUrls host is flagged until recorded', () => {
  const added = { ...configs, 'theater-scene': { ...configs['theater-scene'], extraUrls: [...configs['theater-scene'].extraUrls, 'https://newhost.example.com/feed/'] } };
  assert.deepEqual(L.ledgerProblems(added, L.loadLedger()).missing, ['theater-scene|newhost.example.com']);
});

test('theaterscene.com, the BRO-9575 miss, is covered by the census source', () => {
  const src = require('./outlet-census-sources.js').SOURCES['theater-scene'];
  const bases = (src.parts || [src]).map((p) => p.apiBase);
  assert.ok(bases.some((b) => /theaterscene\.com\/wp-json\/wp\/v2\/reviews/.test(b)));
  assert.equal(L.loadLedger()['theater-scene|theaterscene.com'].via, 'census');
});

test('a sitemap feed (urlTemplate) needs a ledger row too (BRO-10435)', () => {
  const added = { ...configs, fresh: { strategy: 'sitemap', urlTemplate: (y) => `https://sitemap.example.com/${y}.xml` } };
  assert.deepEqual(L.ledgerProblems(added, L.loadLedger()).missing, ['fresh|sitemap.example.com']);
});

test('a feed address that cannot be built fails loudly, never drops out of the ledger check', () => {
  assert.throws(() => L.feedKeys({ broken: { strategy: 'sitemap', urlTemplate: () => { throw new Error('boom'); } } }), /boom/);
});

test('both years the poller reads are checked', () => {
  const year = new Date().getFullYear();
  const keys = L.feedKeys({ y: { strategy: 'sitemap', urlTemplate: (n) => `https://y${n}.example.com/sitemap.xml` } });
  assert.deepEqual(keys, [`y|y${year - 1}.example.com`, `y|y${year}.example.com`]);
});
