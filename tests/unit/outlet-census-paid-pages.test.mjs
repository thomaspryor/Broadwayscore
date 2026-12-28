// BRO-10023: The Reviews Hub answers 403 to GitHub's runners, which left the weekly UK tour finder blind. Its listing
// is read through the paid page reader when refused; every other source keeps to free reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { enumerateWpJson, parseArgs } = require('../../scripts/outlet-census.js');
const { LONDON_SOURCES, SOURCES } = require('../../scripts/lib/outlet-census-sources.js');
const { isIncompleteEnumeration } = require('../../scripts/lib/outlet-census.js');

const src = { kind: 'wp-json', apiBase: 'https://hub.example/posts', weeklyPaidPages: 80 };
const posts = (n, from = 0) => JSON.stringify(Array.from({ length: n }, (_, i) => ({
  link: `https://hub.example/p${from + i}`, date: '2026-12-01T10:00:00', title: { rendered: `Show ${from + i}` }, excerpt: { rendered: '' },
})));
const pageOf = (u) => Number(new URL(u).searchParams.get('offset')) / 100 + 1;
function deps(status, body, paidBody) {
  const calls = { free: 0, paid: 0 };
  return { calls, paidPages: true, retryMs: 0, get: async () => { calls.free++; return { status, body }; },
    fetchPage: async (u) => { calls.paid++; return { content: paidBody(pageOf(u)) }; } };
}

test('a refused listing is read whole through the paid reader, knocking only once', async () => {
  const d = deps(403, 'Forbidden', (p) => posts([0, 100, 99, 100][p] || 0, p * 1000));
  const r = await enumerateWpJson(src, '2024-12-27', d);
  assert.equal(r.items.length, 299); // a short page (99) in the middle does not end it, an empty one does
  assert.deepEqual(d.calls, { free: 1, paid: 4 });
  assert.equal(isIncompleteEnumeration(r.notes), false);
});

test('a 200 block page counts as a refusal', async () => {
  const d = deps(200, '<html>Just a moment...</html>', (p) => posts(p === 1 ? 4 : 0));
  assert.equal((await enumerateWpJson(src, '2024-12-27', d)).items.length, 4);
});

test('no paid read when the free one works, or when the source is not approved for it', async () => {
  const free = deps(200, posts(3), () => posts(9));
  assert.equal((await enumerateWpJson(src, '2024-12-27', free)).items.length, 3);
  assert.equal(free.calls.paid, 0);
  for (const [s, extra] of [[{ ...src, weeklyPaidPages: undefined }, {}], [src, { paidPages: false }]]) {
    const plain = { ...deps(403, 'Forbidden', () => posts(9)), ...extra };
    const r = await enumerateWpJson(s, '2024-12-27', plain);
    assert.equal(plain.calls.paid, 0);
    assert.equal(isIncompleteEnumeration(r.notes), true);
  }
});

test('one bot check part way does not end the walk', async () => {
  let blocked = 1;
  const d = deps(403, '', (p) => (p === 2 && blocked-- > 0 ? '<html>Just a moment...</html>' : posts(p < 3 ? 100 : 0, p * 1000)));
  const r = await enumerateWpJson(src, '2024-12-27', d);
  assert.equal(r.items.length, 200);
  assert.equal(d.calls.paid, 4);
  assert.equal(isIncompleteEnumeration(r.notes), false);
});

test('a paid read that returns no listing, or passes the cap, is marked incomplete', async () => {
  for (const body of ['<html>blocked</html>', '{"code":"x"}', '[{"foo":1}]', '']) {
    const bad = await enumerateWpJson(src, '2024-12-27', deps(403, '', () => body));
    assert.equal(bad.items.length, 0);
    assert.equal(isIncompleteEnumeration(bad.notes), true);
  }
  const d = deps(403, '', (p) => posts(100, p * 1000));
  const capped = await enumerateWpJson({ ...src, weeklyPaidPages: 2 }, '2024-12-27', d);
  assert.equal(d.calls.paid, 2);
  assert.equal(capped.items.length, 200);
  assert.equal(isIncompleteEnumeration(capped.notes), true);
});

test('only The Reviews Hub is approved, and not through the flag the daily poller spends on', () => {
  const flagged = [...Object.entries(SOURCES), ...Object.entries(LONDON_SOURCES)].filter(([, s]) => s.weeklyPaidPages);
  assert.deepEqual(flagged.map(([k]) => k), ['thereviewshub']);
  assert.ok(flagged[0][1].weeklyPaidPages <= 80);
  assert.equal(!!flagged[0][1].proxyRetry, false);
});

test('the switch is off by default and the weekly step passes it', () => {
  assert.equal(!!parseArgs([]).paidPages, false);
  assert.equal(parseArgs(['--paid-pages']).paidPages, true);
});
