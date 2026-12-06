// LIVE-DATA-LANE: reads data/outlet-registry.json (core data the bots edit). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-8440: registered UK outlets with no `region` fell through the cross-market
// guard as "US outlet", so real Polka Peter Pan / fringe reviews were excluded
// as wrongProduction. Pins the registry regions and the guard outcome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const registry = require('../../data/outlet-registry.json');
const g = require('./cross-market-guard.js');

const UK_OUTLETS = ['insidecroydon', 'thisisallthings', 'broadway-baby'];

for (const id of UK_OUTLETS) {
  test(`${id} is a UK-side outlet, not flagged as US on a London show`, () => {
    assert.ok(['london', 'uk'].includes(registry.outlets[id].region), `${id} needs a UK region`);
    const r = g.evaluateForwardCrossMarketGuard({
      outletRegionMap: g.buildOutletRegionMap(registry),
      registeredOutletIds: g.buildRegisteredOutletIds(registry),
      canonicalOutlet: id,
      rawOutlet: id,
      url: `https://example.com/${id}/review`,
      reviewDate: '2026-11-30',
      priorRuns: [],
    });
    assert.equal(r.shouldFlag, false);
  });
}
