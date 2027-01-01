// BRO-10500: a fetch that sends a site's sign-in and follows redirects itself loops forever on a
// site that renews the session by cookie plus redirect (Mail+). On Dec 27 2026 that was fixed in
// the review reader only; the renewal job kept failing for five days with "fetch failed".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.join(import.meta.dirname, '..', '..');
const { fetchProbe } = require('../../scripts/lib/cookie-fetch-probe.js');
const { fetchSignedIn } = require('../../scripts/lib/cookie-redirect-walk.js');

const MAIL = 'newspaper.dailymail.com';
const COOKIES = [{ name: 'login', value: 'ok', domain: MAIL }, { name: 'session', value: 'stale', domain: MAIL }];
const realFetch = globalThis.fetch;
let server; let seen = []; let drops = 0;

before(async () => {
  server = http.createServer((req, res) => {
    const cookie = req.headers.cookie || '';
    seen.push(cookie);
    if (drops > 0) { drops--; req.socket.destroy(); return; }
    if (req.url === '/dead') { res.writeHead(302, { location: '/dead' }); res.end(); return; }
    if (!cookie) { res.end('<p>teaser</p>'); return; }
    if (cookie.includes('session=fresh')) { res.end('<p>the article</p>'); return; }
    res.writeHead(302, { location: req.url, 'set-cookie': 'session=fresh; Path=/; Secure' }); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  globalThis.fetch = (u, opts) => realFetch(base + new URL(u).pathname, opts);
});
after(() => { globalThis.fetch = realFetch; server.close(); });

const probe = (p) => ({ url: `https://${MAIL}${p}`, extractBody: (h) => h.replace(/<[^>]+>/g, '') });
const run = (p, cookies) => { seen = []; return fetchProbe(probe(p), cookies, { userAgent: 'test', retryWaitMs: 1 }); };

test('the renewal probe reads a page whose site renews the session by redirect', async () => {
  assert.equal((await run('/a', COOKIES)).body, 'the article');
  assert.ok(seen.at(-1).includes('login=ok'), 'the rest of the sign-in is kept');
});

test('the no-session control sends no cookie', async () => {
  assert.equal((await run('/a', null)).body, 'teaser');
  assert.deepEqual(seen, ['']);
});

test('one dropped connection is retried; two are reported with the reason', async () => {
  drops = 1;
  assert.equal((await run('/a', null)).body, 'teaser');
  drops = 99;
  await assert.rejects(run('/a', null), /fetch failed \(.+\)/);
  drops = 0;
});

test('a loop that gives nothing new fails and says so', async () => {
  await assert.rejects(run('/dead', COOKIES), /redirect loop with nothing new/);
  await assert.rejects(fetchSignedIn(`https://${MAIL}/dead`, { headers: {} }), (e) => /redirect count exceeded/.test(e.cause.message));
});

// --- the class guard -------------------------------------------------------

/** Raw `fetch(` and `axios.get(` calls that send a Cookie header and follow redirects. */
function offenders(source) {
  const out = [];
  for (const m of source.matchAll(/(?<![\w.$])(?:fetch|axios\.get)\(/g)) {
    let depth = 0; let end = m.index + m[0].length - 1;
    for (; end < source.length; end++) {
      if (source[end] === '(') depth++;
      else if (source[end] === ')' && --depth === 0) break;
    }
    const call = source.slice(m.index, end);
    // `headers` built above the call counts when that code sets a Cookie on it.
    const near = /\bheaders\s*[,}]/.test(call) ? source.slice(Math.max(0, m.index - 600), m.index) : '';
    const cookie = /\bCookie['"]?\s*:/.test(call) || /headers\.Cookie\s*=|\bCookie['"]?\s*:/.test(near);
    // Following is fetch's default, so only an explicit 'manual' or 'error' is safe.
    if (cookie && !/redirect:\s*['"](manual|error)['"]/.test(call)) out.push(source.slice(0, m.index).split('\n').length);
  }
  return out;
}

// The two places that catch the loop themselves and walk it.
const ALLOWED = new Set(['scripts/lib/cookie-redirect-walk.js', 'scripts/lib/fetch-plain.js']);

test('the guard sees both ways a signed-in fetch is written, and not an anonymous one', () => {
  assert.equal(offenders("await fetch(url, { headers: { 'Cookie': c }, redirect: 'follow' })").length, 1);
  assert.equal(offenders("if (c) headers.Cookie = c;\nawait fetch(url, { headers, redirect: 'follow' })").length, 1);
  assert.equal(offenders("await fetch(url, { headers: { Cookie: c } })").length, 1);
  assert.equal(offenders("await axios.get(url, { headers: { 'Cookie': c }, maxRedirects: 5 })").length, 1);
  assert.equal(offenders("await fetch(url, { headers: { Cookie: c }, redirect: 'manual' })").length, 0);
  assert.equal(offenders("await fetch(url, { headers: { Accept: 'x' }, redirect: 'follow' })").length, 0);
});

test('no script sends a sign-in through a fetch that drops renewed cookies', () => {
  const bad = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(f); continue; }
      if (!/\.(js|mjs|cjs|ts)$/.test(e.name) || /\.test\./.test(e.name)) continue;
      const rel = path.relative(ROOT, f);
      if (ALLOWED.has(rel)) continue;
      for (const line of offenders(fs.readFileSync(f, 'utf8'))) bad.push(`${rel}:${line}`);
    }
  };
  walk(path.join(ROOT, 'scripts'));
  assert.deepEqual(bad, [], 'use fetchSignedIn (scripts/lib/cookie-redirect-walk.js) or fetchWithCookiesPlain');
});
