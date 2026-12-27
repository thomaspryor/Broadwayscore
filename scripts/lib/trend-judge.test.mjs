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
  assert.ok(real / N < 0.02, `${real} false alarms in ${N}`);
});

test('a clear step up is caught, a slow climb is caught over 6 months, a tiny one is left alone', () => {
  const total = Array(26).fill(7000);
  const base = (i) => 140 + (i % 3) * 5;
  assert.equal(shareVerdict([...Array(26)].map((_, i) => (i >= 22 ? 240 : base(i))), total).word, 'Rising now');
  assert.equal(levelVerdict([...Array(26)].map((_, i) => (i < 18 ? 1000 + (i % 2) * 40 : 1500 + (i % 4) * 90))).word, 'Up over 6 months');
  assert.equal(judgeShare([...Array(26)].map((_, i) => (i >= 22 ? 8 : 1)), total, [4, 8]).real, null, 'under 50 visits is too few');
});

test('one person behind most of a rise is named; otherwise the pages that gained', () => {
  assert.equal(driver({ now: 257, before: 113, topGain: 118, topNow: 118, pages: [] }).kind, 'one-person');
  assert.deepEqual(driver({ now: 763, before: 434, topGain: 40, topNow: 43, pages: [['/a', 60, 1], ['/b', 108, 53], ['/c', 0, 30]] }), { kind: 'pages', pages: ['/a', '/b'] });
  assert.equal(driver({ now: 83, before: 17, topGain: 6, topNow: 6, pages: [['/x', 6, 0]] }).kind, 'spread');
});

test('something that goes from nothing to real traffic is rising, as a share and as a level', () => {
  const x = [...Array(22).fill(0), ...Array(4).fill(300)];
  assert.equal(shareVerdict(x, Array(26).fill(6000)).word, 'Rising now');
  assert.equal(levelVerdict(x).word, 'Rising now');
  assert.equal(levelVerdict(Array(26).fill(0)).word, 'Normal');
});

test('a fall caused by one person stopping is theirs, and a share never gets the opposite pages as its reason', () => {
  assert.equal(driver({ now: 60, before: 180, topDrop: 114, topBefore: 118, pages: [['/a', 1, 90]] }, 'down').kind, 'one-person');
  assert.equal(driver({ now: 950, before: 1000, topGain: 0, topDrop: 0, pages: [['/a', 1, 90]] }, 'up').kind, 'total');
  assert.equal(driver({ now: 500, before: 300, topGain: 0, topNow: 100, pages: [['/a', 150, 10]] }, 'up').kind, 'pages', 'a steady regular did not cause the rise');
});

test('a climb that began inside the older weeks still counts as a climb', () => {
  const clicks = [1173, 989, 1125, 1043, 1205, 1141, 1085, 953, 1107, 1134, 1106, 1345, 1964, 2558, 2418, 2676, 3214, 2901, 2812, 3046, 2731, 2128, 2163, 2685, 2769, 2449]; // Google search clicks to Dec 20 2026
  assert.equal(levelVerdict(clicks).word, 'Up over 6 months');
});

test('a spike that has already gone is not called up over 6 months', () => {
  const x = [...[...Array(18)].map((_, i) => 1000 + (i % 2) * 20), ...Array(4).fill(3000), ...Array(4).fill(900)];
  assert.notEqual(levelVerdict(x).dir, 'up');
  assert.notEqual(shareVerdict(x, Array(26).fill(7000)).dir, 'up');
});

test('a person who only came less is not said to have stopped', () => {
  assert.equal(driver({ now: 200, before: 300, topDrop: 60, topBefore: 120, pages: [] }, 'down').still, 60);
  assert.equal(driver({ now: 60, before: 180, topDrop: 118, topBefore: 118, pages: [] }, 'down').still, 0);
});

test('one odd week is not a 4-week trend', () => {
  const x = [...[...Array(22)].map((_, i) => 100 + (i % 2) * 6), 100, 100, 100, 300];
  assert.equal(levelVerdict(x).recent, null);
  assert.equal(shareVerdict(x, Array(26).fill(4000)).recent, null);
  assert.equal(levelVerdict([...x.slice(0, 22), 200, 210, 190, 300]).recent, 'up');
});

test('a week with nothing recorded does not wipe out the trend rows', () => {
  const total = Array(26).fill(7000); total[19] = 0;
  const x = [...Array(26)].map((_, i) => (i === 19 ? 0 : i >= 22 ? 400 : 140 + (i % 3) * 5));
  assert.equal(shareVerdict(x, total).recent, 'up');
});

test('one spike or one outage week is not a 6-month trend, and an outage does not hide a real rise', () => {
  const flat = [...Array(26)].map((_, i) => 1000 + (i % 2) * 40);
  const at = (i, v) => flat.map((x, k) => (k === i ? v : x));
  for (const s of [at(25, 3000), at(24, 0), at(19, 0)]) { assert.equal(levelVerdict(s).word, 'Normal'); assert.equal(shareVerdict(s, Array(26).fill(9000)).dir, null); }
  const v = levelVerdict(at(19, 0).map((x, i) => (i >= 22 ? 1315 : x)));
  assert.equal(v.recent, 'up'); assert.ok(v.before > 1000);
});

test('one burst from nothing is not a rise, and traffic going to zero is a fall, not a missing row', () => {
  const burst = [...Array(25).fill(0), 300];
  assert.equal(shareVerdict(burst, Array(26).fill(6000)).dir, null);
  assert.equal(levelVerdict(burst).dir, null);
  for (const n of [2, 3, 4]) assert.equal(levelVerdict([...Array(26)].map((_, i) => (i >= 26 - n ? 0 : 1000 + (i % 2) * 40))).recent, 'down', `${n} zero weeks`);
});

test('a big share rising is judged like the small shares falling beside it', () => {
  const total = Array(26).fill(7000); const wob = (i) => (i % 3) * 20;
  for (const [a, b] of [[0.75, 0.8], [0.92, 0.97]]) {
    const x = [...Array(26)].map((_, i) => Math.round(7000 * (i >= 22 ? b : a)) + wob(i));
    assert.equal(shareVerdict(x, total).recent, 'up');
    assert.equal(shareVerdict(x.map((v) => 7000 - v), total).recent, 'down');
  }
});

test('commission on a handful of sales is never called real', () => {
  const pay = [...[...Array(22)].map((_, i) => i % 3), 5, 6, 7, 5];
  assert.equal(levelVerdict(pay, { rate: true, basis: Array(26).fill(1) }).dir, null);
});
