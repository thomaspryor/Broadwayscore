// LIVE-DATA-LANE: reads data/audit/outlet-feed-health.json (CI-updated) so a newly Cloudflare-blocked lane feed shows up here, not in the blocking batch (BRO-8749)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ls = require('../../scripts/lib/opening-night-lane/lane-sources.js');

// BRO-8749 class guard (advisory, rule 19): the listing poller records feeds Cloudflare refuses on runners as
// directBlocked. A lane feed read direct-only with no paid retry is dark on those same runners (Front Row Center
// missed 3 Broadway openings that way). Every such lane feed must carry retryBlocked.
test('lane feeds the poller finds direct-blocked opt into the paid retry', { todo: 'advisory until a clean run (BRO-8749)' }, () => {
  const health = require('../../data/audit/outlet-feed-health.json').outlets;
  assert.ok(health && Object.keys(health).length > 10, 'outlet-feed-health.json shape changed: expected .outlets');
  const feeds = ls.laneFeeds({ id: 'x-2026', title: 'X', category: 'broadway' });
  const bad = feeds.filter(f => f.directOnly && health[f.outletId] && health[f.outletId].directBlocked && !f.retryBlocked).map(f => f.outletId);
  assert.deepEqual(bad, [], `add retryBlocked: true in lane-sources.js LANE_FEEDS for: ${bad.join(', ')}`);
});
