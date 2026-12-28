// LIVE-DATA-LANE: checks replay evidence in the bot-written outlet-feed-backfill ledger.
// RULE21 / BRO-9903: keep live ledger assertions out of the blocking first-pass test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const { OUTLET_STRATEGY_CONFIG } = require('../../scripts/outlet-listing-poller.js');
const { loadLedger, hostOf, ledgerProblems } = require('../../scripts/lib/outlet-feed-backfill.js');

for (const outletId of [
  'bachtrack', 'cineramafilm', 'jolienstheatrediary', 'liftedleg', 'the-morning-star',
  'chortle', 'theatre-news', 'closeupculture', 'operationlivetheatre',
]) {
  test(outletId + ': the feed has an honest historical replay ledger entry', () => {
    const cfg = OUTLET_STRATEGY_CONFIG[outletId];
    assert.ok(cfg, 'the outlet has a feed strategy');
    const key = outletId + '|' + hostOf(cfg.url);
    const row = loadLedger()[key];
    assert.ok(row, 'record the historical replay, including unresolved live backfills');
    assert.notEqual(row.via, 'baseline');
    assert.match(row.note, /BRO-9903/);
    assert.match(row.note, /replay/i);
    assert.deepEqual(ledgerProblems({ [outletId]: cfg }, { [key]: row }), { missing: [], malformed: [] });
  });
}
