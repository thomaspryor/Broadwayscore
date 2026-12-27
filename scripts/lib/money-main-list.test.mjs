import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { planMoneyImports, fetchMoneySignups } = require('./money-main-list.js');

test('adds new sign-ups once and marks ones already on the list', () => {
  const rows = [
    { email: 'New@X.com' },
    { email: 'on@x.com' },
    { email: 'new@x.com' }, // duplicate, different case
  ];
  const r = planMoneyImports(rows, new Set(['on@x.com']), new Set());
  assert.deepEqual(r.toAdd, ['new@x.com']);
  assert.deepEqual(r.markImported.sort(), ['new@x.com', 'on@x.com']);
  assert.equal(r.skipped.alreadyOnList, 1);
});

test('never re-adds someone handled before who has since left the main list', () => {
  const r = planMoneyImports([{ email: 'left@x.com' }], new Set(), new Set(['left@x.com']));
  assert.deepEqual(r.toAdd, []);
  assert.equal(r.skipped.handledBefore, 1);
});

test('skips Scorecard unsubscribes, test and invalid addresses without marking them', () => {
  const r = planMoneyImports(
    [{ email: 'gone@x.com', unsubscribed_at: '2026-12-01T00:00:00Z' }, { email: 'a@bsc-test.dev' }, { email: 'qa@example.com' }, { email: 'nope' }],
    new Set(), new Set(), (e) => e.endsWith('@example.com'),
  );
  assert.deepEqual(r.toAdd, []);
  assert.deepEqual(r.markImported, []);
  assert.deepEqual(r.skipped, { unsubscribed: 1, test: 2, invalid: 1, handledBefore: 0, alreadyOnList: 0 });
});

test('fetch pages until a short page and returns null without env', async () => {
  assert.equal(await fetchMoneySignups({ url: '', key: 'k' }), null);
  const calls = [];
  const pages = [Array.from({ length: 1000 }, (_, i) => ({ email: `a${i}@x.com` })), [{ email: 'z@x.com' }]];
  const fetchImpl = async (u) => { calls.push(u); return { ok: true, json: async () => pages[calls.length - 1] }; };
  const rows = await fetchMoneySignups({ url: 'https://s.co/', key: 'k', fetchImpl });
  assert.equal(rows.length, 1001);
  assert.match(calls[1], /offset=1000/);
});

test('fetch throws on an HTTP error instead of returning a partial list', async () => {
  const fetchImpl = async () => ({ ok: false, status: 503 });
  await assert.rejects(fetchMoneySignups({ url: 'https://s.co', key: 'k', fetchImpl }), /503/);
});
