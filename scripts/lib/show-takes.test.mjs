import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const T = require('./show-takes.js');

const items = Array.from({ length: 40 }, (_, i) => ({ text: `r${i}` }));
const ids = n => Array.from({ length: n }, (_, i) => `R${i + 1}`);

test('a point raised by fewer reviews than the bar is dropped (owner: one gripe is not enough)', () => {
  const res = T.applyRules({ loved: [{ phrase: 'Lead performance', ids: ids(10) }], gripes: [{ phrase: 'Jazz crooner character', ids: ['R1'] }] },
    { kind: 'critic', good: true, items, min: 4 });
  assert.deepEqual(res.loved.map(x => x.phrase), ['Lead performance']);
  assert.equal(res.gripes.length, 0);
  assert.match(res.dropped[0].why, /support 1 < 4/);
});

test('support is counted from distinct cited reviews, not the model\'s claim', () => {
  const res = T.applyRules({ loved: [{ phrase: 'Set design', ids: ['R1', 'R1', 'R2', 'R99', 'x'] }], gripes: [] }, { kind: 'critic', good: true, items, min: 2 });
  assert.equal(res.loved[0].support, 2);
});

test('banned words and dashes are dropped', () => {
  const res = T.applyRules({ loved: [{ phrase: 'Stunning visuals', ids: ids(9) }, { phrase: 'Score — mostly', ids: ids(9) }], gripes: [] }, { kind: 'critic', good: true, items, min: 4 });
  assert.equal(res.loved.length, 0);
});

test('a split shows only when it is real, and never repeats a loved or gripe line', () => {
  assert.equal(T.isRealSplit(6, 3, 6), false);
  assert.equal(T.isRealSplit(4, 4, 4), true);
  assert.equal(T.isRealSplit(12, 4, 4), false);
  const res = T.applyRules({ loved: [{ phrase: 'Projections', ids: ids(8) }], gripes: [], split: [{ topic: 'Projections', praised: ['R1', 'R2', 'R3', 'R4'], panned: ['R5', 'R6', 'R7', 'R8'] }] },
    { kind: 'critic', good: true, items, min: 4 });
  assert.equal(res.split.length, 0);
});

test('lists are capped at 4+3 for a good grade and 3+4 for a bad one', () => {
  const many = n => Array.from({ length: n }, (_, i) => ({ phrase: `Point ${i}`, ids: ids(6) }));
  const good = T.applyRules({ loved: many(6), gripes: many(6) }, { kind: 'audience', good: true, items, min: 5 });
  assert.deepEqual([good.loved.length, good.gripes.length], [4, 3]);
  const bad = T.applyRules({ loved: many(6), gripes: many(6) }, { kind: 'audience', good: false, items, min: 5 });
  assert.deepEqual([bad.loved.length, bad.gripes.length], [3, 4]);
});

test('audience lists refresh from the uncapped total, so big shows do not freeze', () => {
  const now = new Date('2026-12-13T00:00:00Z');
  const prev = { generatedAt: '2026-12-06T00:00:00Z', reviewCount: 240, totalReviews: 900 };
  assert.equal(T.isDue('audience', prev, { count: 950 }, now), false);
  assert.equal(T.isDue('audience', prev, { count: 1040 }, now), true);
  assert.equal(T.isDue('audience', { ...prev, generatedAt: '2026-11-01T00:00:00Z' }, { count: 901 }, now), true);
  assert.equal(T.isDue('audience', { ...prev, generatedAt: '2026-11-01T00:00:00Z' }, { count: 900 }, now), false);
});

test('critic lists redo after 3+ review changes, or any change after 14 days', () => {
  const now = new Date('2026-12-13T00:00:00Z');
  const prev = { generatedAt: '2026-12-10T00:00:00Z', reviewCount: 30, inputKey: 'a' };
  assert.equal(T.isDue('critic', prev, { count: 31, key: 'b' }, now), false);
  assert.equal(T.isDue('critic', prev, { count: 33, key: 'b' }, now), true);
  assert.equal(T.isDue('critic', { ...prev, generatedAt: '2026-11-20T00:00:00Z' }, { count: 31, key: 'b' }, now), true);
  assert.equal(T.isDue('critic', undefined, { count: 9, key: 'x' }, now), true);
});

test('audience input mixes sources and skips one-liners', () => {
  const by = { 'show-score': [{ text: 'too short', date: '2026-12-01' }, { text: 'x'.repeat(40), date: '2026-12-02' }], mezzanine: [{ text: 'y'.repeat(40), date: '2026-12-03' }] };
  const out = T.pickAudienceReviews(by);
  assert.deepEqual(out.map(r => r.source), ['show-score', 'mezzanine']);
});
