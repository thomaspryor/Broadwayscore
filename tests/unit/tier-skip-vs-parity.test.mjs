// LIVE-DATA-LANE: compares the live skip config with the committed Scrapingdog parity audit file
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
// BRO-8920 class guard: a Scrapingdog skip must not contradict the latest live parity run. DTLI was skipped on
// 2026-09-14 (3% success) and stayed skipped after Scrapingdog recovered to 20/20, sending every opening-night
// lane call to Bright Data (~$3/day) until the entry was found by hand.
const read = (p) => JSON.parse(fs.readFileSync(new URL(p, import.meta.url), 'utf8'));
const skip = read('../../scripts/config/domain-tier-skip.json');
const parity = read('../../data/audit/sd-parity-2026-08.json');

test('no host with a recent >=90% Scrapingdog parity result is skip-listed for scrapingdog', () => {
  for (const [host, r] of Object.entries(parity.hosts || {})) {
    if (!(r.attempts >= 10 && r.successRate >= 0.9)) continue;
    const entry = skip[host] && skip[host].scrapingdog;
    // Only a parity run newer than the skip can contradict it; an older run is the evidence the skip already overrode.
    if (!entry || !entry.skip || !(Date.parse(parity.ranAt) > Date.parse(entry.addedAt))) continue;
    assert.ok(false, `${host} has SD parity ${(r.successRate * 100).toFixed(0)}% but is skip-listed for scrapingdog`);
  }
});
