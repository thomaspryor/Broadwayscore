// BRO-7391: pure unit test for the homeless-defaultCritic finder.
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const { findMisspelledDefaultCritics, findHomelessDefaultCritics, buildEvidencedDefaultHomes } = createRequire(import.meta.url)('./default-critic-home.js');

const reg = {
  _aliasIndex: { 'a-alias': 'a' },
  outlets: {
    a: { defaultCritic: 'Ann' },
    b: { defaultCritic: 'Bob' },
    c: { defaultCritic: 'Cy' },
    d: {},
  },
};

test('flags a default with no reviews at its own outlet but reviews elsewhere (the BRO-7038 shape)', () => {
  const reviews = [
    { outletId: 'x', criticName: 'Bob' }, { outletId: 'x', criticName: 'Bob' },
    { outletId: 'a', criticName: 'Ann' },
  ];
  assert.deepStrictEqual(findHomelessDefaultCritics(reg, reviews),
    [{ outletId: 'b', critic: 'Bob', elsewhere: [{ outletId: 'x', n: 2 }] }]);
});

test('alias outletIds count as home; unseen critics are not flagged', () => {
  const reviews = [{ outletId: 'a-alias', criticName: 'Ann' }];
  assert.deepStrictEqual(findHomelessDefaultCritics(reg, reviews), []);
});

test('fixed registry (default removed) is clean', () => {
  const fixed = { outlets: { b: {} } };
  assert.deepStrictEqual(findHomelessDefaultCritics(fixed, [{ outletId: 'x', criticName: 'Bob' }]), []);
});

test('refuses an empty corpus or malformed registry instead of passing silently', () => {
  assert.throws(() => findHomelessDefaultCritics(reg, []));
  assert.throws(() => findHomelessDefaultCritics({}, [{ outletId: 'x', criticName: 'Bob' }]));
});

test('BRO-10065: a single review at the home is no evidence when the critic reviews more shows elsewhere', () => {
  const row = (outletId, showId, criticName = 'Ann') => ({ outletId, showId, criticName });
  const homes = (rows) => buildEvidencedDefaultHomes(reg, rows).get('Ann');
  assert.equal(homes([row('a', 's1'), row('x', 's2'), row('x', 's3')]), undefined);
  // The only sign of where the critic works, or a tie, still counts.
  assert.deepStrictEqual(homes([row('a', 's1')]), ['a']);
  assert.deepStrictEqual(homes([row('a', 's1'), row('x', 's2')]), ['a']);
  // An established home stays, however much is written elsewhere: a swapped outlet there must still be caught.
  assert.deepStrictEqual(homes([row('a', 's1'), row('a', 's2'), row('x', 's3'), row('x', 's4'), row('x', 's5')]), ['a']);
  // A second, weaker home survives beside an established one, or its own reviews would become suspects.
  const two = { outlets: { a: { defaultCritic: 'Ann' }, b: { defaultCritic: 'Ann' } } };
  assert.deepStrictEqual(buildEvidencedDefaultHomes(two, [row('a', 's1'), row('a', 's2'), row('b', 's3')]).get('Ann'), ['a', 'b']);
});

test('flags a default spelled differently from the byline its own outlet prints', () => {
  const r = { outlets: {
    advance: { defaultCritic: 'Micael J. Fressola' }, artswire: { defaultCritic: 'Mateo Moreno (Critic)' },
    america: { defaultCritic: 'Rob Weinert- Kendt' }, asheville: { defaultCritic: 'Edward Arnaudin' },
    naples: { defaultCritic: 'Chris Silk' }, right: { defaultCritic: 'Ann Lee' }, blog: { defaultCritic: 'Bee' },
  } };
  const reviews = [['advance', 'Michael J. Fressola'], ['artswire', 'Mateo Moreno'], ['america', 'Rob Weinert-Kendt'],
    ['asheville', 'Edwin Arnaudin'], ['naples', 'Harriet Howard Heithaus'], ['right', 'Ann Lee'], ['right', 'Anne Lee'], ['blog', 'Ben']]
    .map(([outletId, criticName]) => ({ outletId, criticName }));
  assert.deepStrictEqual(findMisspelledDefaultCritics(r, reviews).map((x) => `${x.outletId}:${x.byline}`),
    ['advance:Michael J. Fressola', 'america:Rob Weinert-Kendt', 'artswire:Mateo Moreno', 'asheville:Edwin Arnaudin']);
  assert.throws(() => findMisspelledDefaultCritics(r, []), /non-empty/);
});
