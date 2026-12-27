// BRO-9799 class guards over src/: page JSON-LD, email checks, the preview-image route, the admin cookie,
// the login return and the public review form.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ROOT = new URL('../..', import.meta.url).pathname;
const files = fs.readdirSync(path.join(ROOT, 'src'), { recursive: true }).map(String)
  .filter((f) => /\.(tsx?|js)$/.test(f) && !/__tests__|\.test\./.test(f)).map((f) => [f, fs.readFileSync(path.join(ROOT, 'src', f), 'utf8')]);

test('every JSON-LD block goes through jsonLdHtml()', () => {
  const bad = []; let seen = 0;
  for (const [f, s] of files) {
    if (f === 'lib/json-ld.ts') continue;
    for (const part of s.split('application/ld+json').slice(1)) {
      const html = part.slice(0, 500).match(/__html:\s*([\w.]+)/);
      if (!html) continue;
      seen += 1;
      if (html[1] !== 'jsonLdHtml') bad.push(f);
    }
  }
  assert.ok(seen > 70, `only ${seen} blocks found; the pattern stopped matching`);
  assert.deepEqual(bad, []);
});

test('jsonLdHtml cannot close its script tag and stays valid JSON', async () => {
  const { jsonLdHtml } = await import('../../src/lib/json-ld.ts');
  const v = { name: '</script><script>alert(1)</script>\u2028' };
  assert.doesNotMatch(jsonLdHtml(v), /<|\u2028/);
  assert.deepEqual(JSON.parse(jsonLdHtml(v)), v);
});

test('server code has no email pattern of its own', () => {
  const bad = files.filter(([f, s]) => /^(app\/api|lib)\//.test(f) && f !== 'lib/email-format.js' && /\[\^\\s@\][^\n]*@\[\^\\s@\]\+\\\./.test(s)).map(([f]) => f);
  assert.deepEqual(bad, []);
});

test('isEmailFormat is right on real shapes and fast on hostile ones', () => {
  const { isEmailFormat } = require('../../src/lib/email-format.js');
  for (const ok of ['a@b.co', 'first.last+x@mail.example.co.uk']) assert.ok(isEmailFormat(ok), ok);
  for (const bad of ['a@b', 'a b@c.d', '@b.co', 'a@b..co', 'a@.co', null, {}, `a@${'b'.repeat(300)}.co`]) assert.ok(!isEmailFormat(bad), String(bad));
  const t = process.hrtime.bigint();
  isEmailFormat(`a@${'.'.repeat(500000)}@`);
  isEmailFormat(`a@${'.b'.repeat(125)}@`);
  assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 50);
});

test('/api/og never fetches an address from the query string', async () => {
  globalThis.React = (await import('react')).default;
  const { GET } = await import('../../src/app/api/og/route.tsx');
  const { NextRequest } = await import('next/server');
  const real = globalThis.fetch; const asked = [];
  globalThis.fetch = async (u) => { asked.push(String(u?.url || u)); return new Response('', { status: 404 }); };
  try {
    for (const qs of ['type=show&title=W&poster=', 'type=browse&title=W&posters=', 'type=home&posters=']) {
      for (const p of ['https://internal.test/x.png', '//internal.test/x', '/images/../api/x', '/images//internal.test']) {
        const res = await GET(new NextRequest(`https://broadwayscorecard.com/api/og?${qs}${encodeURIComponent(p)}`));
        await res.arrayBuffer().catch(() => {});
      }
    }
  } finally { globalThis.fetch = real; }
  assert.deepEqual(asked.filter((u) => /internal\.test|\/api\//.test(u)), []);
});

test('the admin cookie is path-scoped and never holds the token', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/app/api/admin/login/route.ts'), 'utf8');
  assert.doesNotMatch(src, /response\.cookies\.set\(/);
  assert.match(src, /adminCookieValue\(expected\)/);
  const auth = fs.readFileSync(path.join(ROOT, 'src/lib/admin-auth.ts'), 'utf8');
  const paths = JSON.parse(auth.match(/ADMIN_COOKIE_PATHS = (\[[^\]]*\])/)[1].replace(/'/g, '"'));
  assert.ok(paths.every((p) => p.length > 1 && !'/ingest'.startsWith(p)));
  // Every route that asks isAdmin() must sit under a path that receives the cookie.
  const users = files.filter(([f, s]) => /^app\/.*(page|route)\.tsx?$/.test(f) && /await isAdmin\(\)/.test(s)).map(([f]) => `/${path.dirname(f).slice(4)}`);
  assert.ok(users.length > 10);
  assert.deepEqual(users.filter((u) => !paths.some((p) => u === p || u.startsWith(`${p}/`))), []);
});

test('tokens in a link sign nobody in unless this browser started a Google sign-in', async () => {
  const { startedOAuthSignIn, markOAuthRedirect } = await import('../../src/lib/supabase.ts');
  const store = {}; const had = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } } });
  try {
    assert.equal(startedOAuthSignIn(), false);
    store.bsc_signin_pending = JSON.stringify({ provider: 'google', ts: Date.now() - 1000 });
    assert.equal(startedOAuthSignIn(), true);
    store.bsc_signin_pending = JSON.stringify({ provider: 'email', ts: Date.now() });
    assert.equal(startedOAuthSignIn(), false);
    store.bsc_signin_pending = JSON.stringify({ provider: 'google', ts: Date.now() - 2 * 3600e3 });
    assert.equal(startedOAuthSignIn(), false);
    markOAuthRedirect();
    assert.equal(startedOAuthSignIn(), true);
    store.bsc_signin_pending = JSON.stringify({ provider: 'email', ts: Date.now() });
    assert.equal(startedOAuthSignIn(), true, 'an email attempt meanwhile does not cancel the Google return');
    markOAuthRedirect(Date.now() - 2 * 3600e3);
    assert.equal(startedOAuthSignIn(), false);
  } finally { Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: had }); }
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/supabase.ts'), 'utf8');
  assert.match(src, /detectSessionInUrl: \(_url, params\)[\s\S]{0,300}startedOAuthSignIn\(\)/);
  // Without this call every Google sign-in would be ignored on return.
  assert.match(fs.readFileSync(path.join(ROOT, 'src/contexts/AuthContext.tsx'), 'utf8'), /markOAuthRedirect\(\);\s+const \{ error \} = await client\.auth\.signInWithOAuth/);
});

test('the review form writes one clean line per field and holds back a flood', async () => {
  process.env.GH_DISPATCH_TOKEN = 'test';
  const { POST } = await import('../../src/app/api/submit-review/route.ts');
  const { NextRequest } = await import('next/server');
  const real = globalThis.fetch; let created = []; let recent = [];
  globalThis.fetch = async (u, o) => {
    if (o?.method === 'POST') { created.push(JSON.parse(o.body)); return Response.json({ number: 1 }); }
    if (String(u).includes('/search/')) return Response.json({ total_count: 1, items: [{ body: '### Review URL\nhttps://other.test/\n\n### Additional Notes\nhttps://x.test/r', labels: [] }] });
    return Response.json(recent);
  };
  let ip = 0;
  const send = (f) => { const fd = new FormData(); for (const [k, v] of Object.entries(f)) fd.set(k, v); return POST(new NextRequest('https://broadwayscorecard.com/api/submit-review', { method: 'POST', body: fd, headers: { 'x-forwarded-for': `10.0.0.${ip++}` } })); };
  try {
    const res = await send({ review_url: 'https://x.test/r', show_name: 'A\n### Review URL\nhttps://evil.test', notes: 'hi @someone see #12\n### Review URL\nhttps://evil.test me@example.com' });
    assert.equal(res.status, 200);
    assert.equal(created.length, 1, 'a link typed in someone else\'s notes is not a duplicate');
    assert.equal((created[0].body.match(/^### Review URL$/gm) || []).length, 1);
    assert.doesNotMatch(created[0].body, /@someone|#12|me@example\.com/);
    for (const bad of ['https://x.test/a\nb', 'https://x.test/a b']) assert.equal((await send({ review_url: bad })).status, 400, JSON.stringify(bad));
    created = [];
    assert.equal((await send({ review_url: 'https://x.test/a"<b>' })).status, 200);
    assert.match(created[0].body, /^https:\/\/x\.test\/a%22%3Cb%3E$/m);
    created = []; recent = Array.from({ length: 30 }, () => ({ created_at: new Date().toISOString() }));
    assert.equal((await send({ review_url: 'https://x.test/z' })).status, 429);
    assert.equal(created.length, 0);
  } finally { globalThis.fetch = real; }
});
