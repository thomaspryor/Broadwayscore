// BRO-7207 (final pass): the last four unexplained same-critic pairs and the one syndicated pair.
// Uses the real audit functions and the real allowlist (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { pairs: allowlist } = require('../../scripts/config/same-critic-pairs-allowlist.json');
const { findUnexplainedSameCriticPairs } = require('../../scripts/audit-syndicated-critic-pairs.js');

const row = (showId, outletId, criticName) => ({ showId, outletId, criticName });

test('separate reviews read side by side are allowlisted with both URLs', () => {
  const rows = [
    row('betty-blue-eyes-west-end-2011', 'express-uk', 'Mark Shenton'),
    row('betty-blue-eyes-west-end-2011', 'thestage', 'Mark Shenton'),
    row('two-strangers-carry-a-cake-across-new-york-west-end-2024', 'london-theatre', 'Marianka Swain'),
    row('two-strangers-carry-a-cake-across-new-york-west-end-2024', 'telegraph', 'Marianka Swain'),
  ];
  assert.deepEqual(findUnexplainedSameCriticPairs(rows, allowlist).unexplained, []);
  for (const showId of ['betty-blue-eyes-west-end-2011', 'two-strangers-carry-a-cake-across-new-york-west-end-2024']) {
    for (const e of allowlist.filter((p) => p.showId === showId && /BRO-7207/.test(p.reason))) {
      assert.equal((e.reason.match(/https?:\/\/\S+/g) || []).length, 2, `${showId} must cite both articles`);
    }
  }
});

test('Culture Sauce teasers of an EW review are not allowlisted as separate reviews', () => {
  // The Culture Sauce posts end "Check out my <grade> review on EW.com": one review, so the pair must
  // be resolved by duplicateOf (data/pending-fixes/bro-7207-3.json), never by the allowlist.
  const geierEw = allowlist.filter((p) => p.critic === 'Thom Geier' && p.outlets.includes('culturesauce') && p.outlets.includes('ew'));
  assert.deepEqual(geierEw.map((p) => p.showId), []);
  const rows = [row('holler-if-ya-hear-me-2014', 'culturesauce', 'Thom Geier'), row('holler-if-ya-hear-me-2014', 'ew', 'Thom Geier')];
  assert.equal(findUnexplainedSameCriticPairs(rows, allowlist).unexplained.length, 1, 'a shipping teaser + EW pair must still be reported');
});

test('every allowlist entry names two outlets and gives a reason', () => {
  for (const e of allowlist) {
    assert.equal(e.outlets.length, 2, `${e.showId}/${e.critic}`);
    assert.ok(typeof e.reason === 'string' && e.reason.length > 20, `${e.showId}/${e.critic} needs a reason`);
  }
});
