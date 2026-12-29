import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { pairKey, baselineKeySet, computeNewViolators, dedupeClustersByPair } = require('./duplicate-shows-baseline.js');

test('verified Degenerates encore is baselined without masking a third entry', () => {
  // Fixture, not the live file: a pair that stops being detected is pruned from it (BRO-10134).
  const baseline = baselineKeySet([{ a: 'degenerates-off-broadway-2026', b: 'degenerates-return-off-broadway-2026' }]);
  const original = 'degenerates-off-broadway-2026';
  const encore = 'degenerates-return-off-broadway-2026'; // renamed, BRO-9689
  const third = 'degenerates-extra-stub-off-broadway-2026';
  const pair = (a, b, reason) => ({ a: { id: a }, b: { id: b }, reason });
  // Enrichment changed the finding from incomplete-stub to shared venue tokens.
  // The verified exception must survive that drift and reversed discovery order.
  for (const reason of ['incomplete-stub', 'shared-venue-token:playwrights,horizons']) {
    for (const [a, b] of [[original, encore], [encore, original]]) {
      const clusters = [{ key: 'degenerates|2026', pairs: [
        pair(a, b, reason), pair(original, third, reason), pair(encore, third, reason),
      ] }];
      assert.deepEqual(computeNewViolators(clusters, baseline), [{
        key: 'degenerates|2026', pairs: [pair(original, third, reason), pair(encore, third, reason)],
      }]);
    }
  }
});

test('pairKey is order-independent', () => {
  assert.equal(pairKey('a-show', 'b-show'), pairKey('b-show', 'a-show'));
});

test('baselineKeySet builds a Set from a-id/b-id pairs', () => {
  const set = baselineKeySet([{ a: 'show-1', b: 'show-2' }]);
  assert.equal(set.size, 1);
  assert.ok(set.has(pairKey('show-1', 'show-2')));
});

test('baselineKeySet tolerates a missing/empty array', () => {
  assert.equal(baselineKeySet(undefined).size, 0);
  assert.equal(baselineKeySet([]).size, 0);
});

test('computeNewViolators: stays silent when the whole cluster is baselined', () => {
  const clusters = [
    {
      key: 'christmas carol|2026',
      pairs: [{ a: { id: 'a-christmas-carol-west-end-2026' }, b: { id: 'a-christmas-carol-off-broadway-2026' }, reason: 'incomplete-stub' }],
    },
  ];
  const baseline = baselineKeySet([{ a: 'a-christmas-carol-west-end-2026', b: 'a-christmas-carol-off-broadway-2026' }]);
  assert.deepEqual(computeNewViolators(clusters, baseline), []);
});

test('computeNewViolators: baseline hit is order-independent (b/a swapped in baseline)', () => {
  const clusters = [
    {
      key: 'christmas carol|2026',
      pairs: [{ a: { id: 'show-a' }, b: { id: 'show-b' }, reason: 'incomplete-stub' }],
    },
  ];
  const baseline = baselineKeySet([{ a: 'show-b', b: 'show-a' }]);
  assert.deepEqual(computeNewViolators(clusters, baseline), []);
});

test('computeNewViolators: flags a pair not in the baseline, keeps baselined ones out', () => {
  const clusters = [
    {
      key: 'some title|2026',
      pairs: [
        { a: { id: 'known-a' }, b: { id: 'known-b' }, reason: 'incomplete-stub' },
        { a: { id: 'new-a' }, b: { id: 'new-b' }, reason: 'shared-venue-token:globe' },
      ],
    },
  ];
  const baseline = baselineKeySet([{ a: 'known-a', b: 'known-b' }]);
  const result = computeNewViolators(clusters, baseline);
  assert.equal(result.length, 1);
  assert.equal(result[0].pairs.length, 1);
  assert.equal(result[0].pairs[0].a.id, 'new-a');
});

test('computeNewViolators: a cluster fully covered by the baseline is dropped, not left empty', () => {
  const clusters = [
    { key: 'x', pairs: [{ a: { id: 'p1' }, b: { id: 'p2' }, reason: 'r' }] },
  ];
  const baseline = baselineKeySet([{ a: 'p1', b: 'p2' }]);
  assert.deepEqual(computeNewViolators(clusters, baseline), []);
});

test('computeNewViolators: reason drift does not create a false-new finding', () => {
  const clusters = [
    { key: 'x', pairs: [{ a: { id: 'p1' }, b: { id: 'p2' }, reason: 'shared-venue-token:globe' }] },
  ];
  // Baselined under a different reason (e.g. was incomplete-stub last run) —
  // identity is (a.id, b.id) only, so this still counts as baselined.
  const baseline = baselineKeySet([{ a: 'p1', b: 'p2' }]);
  assert.deepEqual(computeNewViolators(clusters, baseline), []);
});

test('computeNewViolators: empty baseline flags every pair', () => {
  const clusters = [
    { key: 'x', pairs: [{ a: { id: 'p1' }, b: { id: 'p2' }, reason: 'r' }] },
  ];
  const result = computeNewViolators(clusters, baselineKeySet([]));
  assert.equal(result.length, 1);
});

test('computeNewViolators: tolerates an empty clusters array', () => {
  assert.deepEqual(computeNewViolators([], baselineKeySet([{ a: 'x', b: 'y' }])), []);
  assert.deepEqual(computeNewViolators(undefined, baselineKeySet([{ a: 'x', b: 'y' }])), []);
});

// dedupeClustersByPair — the invariant this module's Set-not-multiset choice
// rests on ("a given pair appears at most once per scan") stopped being free
// once audit-duplicate-shows.js gained a third detection pass that can reach
// the same pair as the title+year pass.

test('dedupeClustersByPair: one pair reached by two passes is kept ONCE, in the first pass', () => {
  const clusters = [
    { key: 'amaze|2025', pairs: [{ a: { id: 's-2025' }, b: { id: 's-2026' }, reason: 'shared-venue-token:globe' }] },
    { key: 'ticket-identity@todaytix:44453', pairs: [{ a: { id: 's-2026' }, b: { id: 's-2025' }, reason: 'shared-ticket-identity' }] },
  ];
  const out = dedupeClustersByPair(clusters);
  assert.equal(out.length, 1, 'the second cluster must be dropped entirely, not emptied');
  assert.equal(out[0].key, 'amaze|2025', 'the FIRST pass wins, preserving existing output');
  assert.equal(out[0].pairs[0].reason, 'shared-venue-token:globe');
});

test('dedupeClustersByPair: reversed id order is the same pair', () => {
  const clusters = [
    { key: 'k1', pairs: [{ a: { id: 'b' }, b: { id: 'a' }, reason: 'r1' }] },
    { key: 'k2', pairs: [{ a: { id: 'a' }, b: { id: 'b' }, reason: 'r2' }] },
  ];
  assert.equal(dedupeClustersByPair(clusters).length, 1);
});

test('dedupeClustersByPair: distinct pairs all survive, and a cluster keeps only its new pairs', () => {
  const clusters = [
    { key: 'k1', pairs: [{ a: { id: 'a' }, b: { id: 'b' }, reason: 'r' }] },
    {
      key: 'k2',
      pairs: [
        { a: { id: 'a' }, b: { id: 'b' }, reason: 'dup' },
        { a: { id: 'c' }, b: { id: 'd' }, reason: 'new' },
      ],
    },
  ];
  const out = dedupeClustersByPair(clusters);
  assert.equal(out.length, 2);
  assert.equal(out[1].pairs.length, 1, 'the already-seen pair is dropped, the new one stays');
  assert.equal(out[1].pairs[0].reason, 'new');
});

test('dedupeClustersByPair: a baseline built from deduped clusters has no repeated pair', () => {
  // The concrete harm: --update-baseline flatMaps clusters into the baseline
  // JSON, so a doubly-reported pair would be written twice.
  const clusters = [
    { key: 'k1', pairs: [{ a: { id: 'x' }, b: { id: 'y' }, reason: 'r1' }] },
    { key: 'k2', pairs: [{ a: { id: 'x' }, b: { id: 'y' }, reason: 'r2' }] },
  ];
  const flat = dedupeClustersByPair(clusters).flatMap((c) => c.pairs.map((p) => ({ a: p.a.id, b: p.b.id })));
  assert.equal(flat.length, 1);
  assert.equal(baselineKeySet(flat).size, 1);
});

test('dedupeClustersByPair: tolerates empty/undefined input and pairless clusters', () => {
  assert.deepEqual(dedupeClustersByPair([]), []);
  assert.deepEqual(dedupeClustersByPair(undefined), []);
  assert.deepEqual(dedupeClustersByPair([{ key: 'k', pairs: [] }]), []);
});

test('BRO-9672: a declared separate run is not a new violation, an undeclared twin still is', async () => {
  const { dropDeclaredDistinct } = await import('./duplicate-shows-baseline.js');
  const pair = (a, b) => ({ key: 'k', pairs: [{ a: { id: a }, b: { id: b } }] });
  const shows = [{ id: 'run-1' }, { id: 'run-2', priorRuns: [{ id: 'run-1' }] }, { id: 'x', distinctFrom: ['y'] }, { id: 'y' }, { id: 'z', priorRuns: [{ venue: 'no id' }] }];
  assert.deepEqual(dropDeclaredDistinct([pair('run-1', 'run-2'), pair('y', 'x')], shows), []);
  assert.equal(dropDeclaredDistinct([pair('run-1', 'z')], shows).length, 1);
});
