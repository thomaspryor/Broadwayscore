import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { judgeShare, levelVerdict, shareVerdict, driver } = createRequire(import.meta.url)('./trend-judge.js');

// Repeatable random numbers, so the false-alarm rate below is a fixed fact.
function rng(seed) { let a = seed; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

test('steady shares and levels with normal weekly swings are rarely called real', () => {
  const r = rng(7); const g = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  let real = 0; const N = 2000;
  for (let i = 0; i < N; i++) {
    const v = levelVerdict([...Array(26)].map(() => 1000 * (1 + 0.15 * g())));
    if (v.dir) real++;
  }
  assert.ok(real / N < 0.03, `${real} false alarms in ${N}`);
});

test('a clear step up is caught, a slow climb is caught over 6 months, a tiny one is left alone', () => {
  const total = Array(26).fill(7000);
  const base = (i) => 140 + (i % 3) * 5;
  assert.equal(shareVerdict([...Array(26)].map((_, i) => (i >= 22 ? 240 : base(i))), total).word, 'Rising now');
  assert.equal(levelVerdict([...Array(26)].map((_, i) => (i < 18 ? 1000 + (i % 2) * 40 : 1500 + (i % 4) * 90))).word, 'Up over 6 months');
  assert.equal(judgeShare([...Array(26)].map((_, i) => (i >= 22 ? 8 : 1)), total, [4, 8]).real, null, 'under 50 visits is too few');
});

test('one person behind most of a rise is named; otherwise the pages that gained', () => {
  assert.equal(driver({ now: 257, before: 113, topPerson: 118, pages: [] }).kind, 'one-person');
  assert.deepEqual(driver({ now: 763, before: 434, topPerson: 43, pages: [['/a', 60, 1], ['/b', 108, 53], ['/c', 0, 30]] }), { kind: 'pages', pages: ['/a', '/b'] });
  assert.equal(driver({ now: 83, before: 17, topPerson: 6, pages: [['/x', 6, 0]] }).kind, 'spread');
});
