// BRO-10114: isTopCriticReview runs for every top-critic review on a cold server.
// It must not walk the ~1,600-key outlet registry when the outlet is in it: that
// was half the cost of scoring every show before a show page's first byte.
import { it } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'module';

const { isTopCriticReview } = createRequire(import.meta.url)('../../scripts/lib/compute-critic-score.js');

const registry = { known: {}, auto: { autoRegistered: true } };
const top = outletId => ({ criticName: 'Jesse Green', outletId });

it('keeps the outlet rules', () => {
  assert.equal(isTopCriticReview(top(' Known '), registry), true);
  assert.equal(isTopCriticReview(top('auto'), registry), false);
  assert.equal(isTopCriticReview(top('nytimes'), registry), true); // tier override, not in this registry
  assert.equal(isTopCriticReview(top('made-up'), registry), false);
  assert.equal(isTopCriticReview(top(undefined), registry), false);
  // No registry loaded: the byline decides.
  assert.equal(isTopCriticReview(top('made-up'), {}), true);
  assert.equal(isTopCriticReview(top(undefined), {}), true);
  assert.equal(isTopCriticReview({ criticName: 'Nobody', outletId: 'known' }, registry), false);
});

it('does not enumerate the registry for an outlet it holds', () => {
  let walks = 0;
  const watched = new Proxy(registry, { ownKeys: t => { walks++; return Reflect.ownKeys(t); } });
  assert.equal(isTopCriticReview(top('known'), watched), true);
  assert.equal(isTopCriticReview(top('auto'), watched), false);
  assert.equal(walks, 0);
});
