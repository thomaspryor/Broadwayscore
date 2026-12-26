import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { disqualifyingPath } = require('./api-fallback-disqualifier-core.js');
const registry = require('./reconcile-merged-json.js');

const audit = 'data/audit/';
test('serialized ground-truth report permits fallback', () => {
  assert.equal(disqualifyingPath([audit + 'outlet-ground-truth.json'], registry), null);
});

// These paths must remain blocked until they have a merge preserving their
// individual state semantics. Whole-file replacement loses concurrent updates.
for (const [file, reason] of [
  ['exclusion-daily-totals.json', 'rebuilds write overlapping day snapshots'],
  ['landings.jsonl', 'append-only landing proofs must retain order and concurrent rows'],
  ['pipeline-health/collect-review-texts.last-success', 'parallel collection runs can race'],
  ['recover-ratings-state.json', 'independent workflows update and prune attempt keys'],
  ['verify-all-scored-state.json', 'concurrent rebuilds update and prune alert state'],
  ['stage-latency.jsonl', 'multiple writers append and rotate; BRO-9632 separates it'],
]) {
  test(`${file} stays disqualified: ${reason}`, () => {
    const path = audit + file;
    assert.equal(disqualifyingPath([path], registry), path);
  });
}
