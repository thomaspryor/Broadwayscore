import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planNotifications, buildDigestEmail } = require('./money-signup-notify.js');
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
    const { html } = buildDigestEmail({ items: [{ row: { email: 'reader@example.com', first_page: page }, ordinal: 1 }] }, 1);
    assert.doesNotMatch(html, /biz_gate|\/biz/);
    assert.doesNotMatch(html, /biz_gate:\/biz/);
  } finally {
    Object.assign(globalThis, saved);
    if (oldUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL; else process.env.NEXT_PUBLIC_SUPABASE_URL = oldUrl;
    if (oldKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY; else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = oldKey;
  }
});

test('owner notices omit internal signup details and explain grouped sign-ups', () => {
  for (const first_page of ['biz_gate:/biz', 'biz-season:/biz/season', 'show-page:/show/example', 'BRO-1234 scripts/example.js Codex lane']) {
    const row = { email: 'reader@example.com', first_page, role: 'fan', created_at: '2026-12-01' };
    const html = buildDigestEmail({ items: [{ row, ordinal: 1 }] }, 1).html;
    assert.doesNotMatch(html, /biz_gate|biz-season|show-page|\/biz|\/show|BRO-1234|scripts\/|Codex|\blane\b|First page path|Signup source/i);
  }
  const html = buildDigestEmail({ items: [{ row: { email: 'reader@example.com' }, ordinal: 1 }] }, 1).html;
  assert.doesNotMatch(html, /per-run cap/i);
  assert.match(html, /sign-ups arrived close together/i);
});

test('an ordinary sign-up sends no email: the script only ever sends the burst (BRO-9871)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../money-signup-notify.js', import.meta.url), 'utf8');
  assert.equal(src.match(/sendEmailAlert\(/g).length, 1);
  assert.match(src, /: plan\.digest;/);
  assert.equal(planNotifications([{ email: 'a@example.com', created_at: '2026-12-16T12:00:00Z' }], { now: '2026-12-16T13:00:00Z' }).digest, null);
});
