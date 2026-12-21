import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planNotifications, buildSignupEmail, buildDigestEmail } = require('./money-signup-notify.js');
const { require: tsxRequire } = require('tsx/cjs/api');
const gate = tsxRequire('../../src/lib/money-gate.ts', import.meta.url);

test('gate stores its source and path without exposing them in the notice', async () => {
  const saved = { window: globalThis.window, sessionStorage: globalThis.sessionStorage, localStorage: globalThis.localStorage, fetch: globalThis.fetch };
  const oldUrl = process.env.NEXT_PUBLIC_SUPABASE_URL, oldKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const storage = () => { const map = new Map(); return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) }; };
  let page;
  globalThis.window = { location: { pathname: '/biz', search: '' } };
  globalThis.sessionStorage = storage(); globalThis.localStorage = storage();
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.invalid'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test';
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://dns.google/')) return { ok: true, json: async () => ({ Status: 0, Answer: [{ type: 15, data: '10 mx.example' }] }) };
    if (String(url).includes('/rpc/')) page = JSON.parse(init.body).p_page;
    return { ok: true };
  };
  try {
    gate.recordMoneySignIn('biz_gate');
    await gate.completeMoneySignIn('reader@example.com');
    assert.equal(page, 'biz_gate:/biz');
    const { html } = buildSignupEmail({ row: { email: 'reader@example.com', first_page: page }, ordinal: 1 });
    assert.doesNotMatch(html, /biz_gate|\/biz/);
    assert.doesNotMatch(html, /biz_gate:\/biz/);
  } finally {
    Object.assign(globalThis, saved);
    if (oldUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL; else process.env.NEXT_PUBLIC_SUPABASE_URL = oldUrl;
    if (oldKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY; else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = oldKey;
  }
});

test('a delayed run reports each signup ordinal without a contradictory current total', () => {
  // The December 16 report described a person with signup_count 1 at ordinal 129
  // when 131 people were in the table. The last two rows are later signups.
  const rows = Array.from({ length: 131 }, (_, i) => ({
    email: `person${i}@example.com`,
    created_at: i < 128 ? '2026-12-14T00:00:00Z' : `2026-12-16T1${i - 128}:00:00Z`,
    signup_count: 1,
  }));
  const plan = planNotifications(rows, { now: '2026-12-16T13:00:00Z' });
  assert.equal(plan.total, 131);
  assert.deepEqual(plan.send.map(({ ordinal }) => ordinal), [129, 130, 131]);
  for (const item of plan.send) {
    const { subject, html } = buildSignupEmail(item, plan.total);
    assert.match(subject, new RegExp(`#${item.ordinal}$`));
    assert.match(html, /<strong>Sign-up count:<\/strong> 1<\/li>/);
    assert.match(html, new RegExp(`<strong>Total sign-ups:</strong> ${item.ordinal}</li>`));
    assert.doesNotMatch(html, /\(131 now\)|Running total:/);
  }
});

test('owner notices omit internal signup details and explain grouped sign-ups', () => {
  for (const first_page of ['biz_gate:/biz', 'biz-season:/biz/season', 'show-page:/show/example', 'BRO-1234 scripts/example.js Codex lane']) {
    const row = { email: 'reader@example.com', first_page, role: 'fan', created_at: '2026-12-01' };
    const html = buildSignupEmail({ row, ordinal: 1 }).html;
    assert.doesNotMatch(html, /biz_gate|biz-season|show-page|\/biz|\/show|BRO-1234|scripts\/|Codex|\blane\b|First page path|Signup source/i);
  }
  const html = buildDigestEmail({ items: [{ row: { email: 'reader@example.com' }, ordinal: 1 }] }, 1).html;
  assert.doesNotMatch(html, /per-run cap/i);
  assert.match(html, /sign-ups arrived close together/i);
});
