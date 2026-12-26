// BRO-9066 class guard: scripts/apply-orphan-production.js must refuse a spec whose id suffix disagrees with
// the category it will be written with (proposeEntry mints -west-end-YYYY for every West End cluster).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { orphanSpecIdProblem } = require('../../scripts/lib/show-id-market-suffix.js');
const { proposeEntry } = require('../../scripts/lib/orphan-production-clusters.js');

test('West End cluster proposal id is refused for the default off-west-end category, with the fixed id suggested', () => {
  const p = proposeEntry({ titleKey: 'wendy', title: 'Wendy & Peter Pan', market: 'west-end', firstMs: Date.UTC(2025, 11, 1), lastMs: Date.UTC(2025, 11, 20), count: 5, hosts: {} }, new Set());
  const hit = orphanSpecIdProblem({ id: p.proposedId, market: 'west-end' });
  assert.ok(hit, 'raw proposal id must be flagged');
  assert.equal(hit.suggestedId, 'wendy-and-peter-pan-off-west-end-2025');
});
test('matching ids pass', () => {
  assert.equal(orphanSpecIdProblem({ id: 'x-off-west-end-2025', market: 'west-end' }), null);
  assert.equal(orphanSpecIdProblem({ id: 'x-west-end-2025', market: 'west-end', category: 'west-end' }), null);
  assert.equal(orphanSpecIdProblem({ id: 'x-off-broadway-2025', market: 'broadway' }), null);
});
test('off-broadway spec with a west-end suffix is refused', () => {
  assert.ok(orphanSpecIdProblem({ id: 'x-west-end-2025', market: 'broadway' }));
});
test('west-end category with an -off-west-end id is refused unless idSuffixOk', () => {
  assert.ok(orphanSpecIdProblem({ id: 'x-off-west-end-2026', market: 'west-end', category: 'west-end' }));
  assert.equal(orphanSpecIdProblem({ id: 'noises-off-west-end-2023', market: 'west-end', category: 'west-end', idSuffixOk: true }), null);
});
test('west-end category on a non-west-end market is refused', () => {
  assert.ok(orphanSpecIdProblem({ id: 'x-west-end-2026', market: 'broadway', category: 'west-end' }));
  assert.equal(orphanSpecIdProblem({ id: 'x-west-end-2026', market: 'west-end', category: 'west-end' }), null);
});
