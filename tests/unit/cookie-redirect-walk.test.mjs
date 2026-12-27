// From 2026-12-27 17:24 UTC every Mail+ article failed with "redirect count exceeded": the site
// renews a stale session with Set-Cookie plus a redirect to the same page, and global fetch drops
// the new cookie. These run the real fetch against a local server that behaves that way.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const loader = require('../../scripts/lib/cookie-loader.js');
const realBuild = loader.buildCookieHeaderForUrl;
loader.buildCookieHeaderForUrl = (u) => (new URL(u).hostname === 'reader.example.com' ? 'login=ok; session=stale' : null);
const { fetchWithCookiesPlain } = require('../../scripts/lib/fetch-plain.js');
const { parseSetCookie } = require('../../scripts/lib/cookie-redirect-walk.js');

const realFetch = globalThis.fetch;
const realError = console.error;
let server;
let base;
let requests = [];
let log = [];
before(async () => {
  server = http.createServer((req, res) => {
    const host = req.headers['x-host'];
    const cookie = req.headers.cookie || '';
    requests.push({ host, path: req.url, cookie });
    const redirect = (to, set) => { res.writeHead(302, { location: to, ...(set ? { 'set-cookie': set } : {}) }); res.end(); };
    if (req.url === '/renew') return cookie.includes('session=fresh') ? res.end('the article') : redirect('/renew', ['session=fresh; Path=/; Secure']);
    if (req.url === '/dead') return redirect('/dead');
    if (req.url === '/away') return cookie.includes('session=fresh') ? res.end('back') : redirect('https://login.other.com/in', []);
    if (req.url === '/in') return redirect('https://reader.example.com/set', ['theirs=1']);
    if (req.url === '/set') return redirect('/away', ['session=fresh']);
    if (req.url === '/plain-http') return redirect(cookie ? 'http://reader.example.com/plain-http' : '/');
    res.end('home');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  // Same fetch, pointed at the local server; "follow" loops exactly as the real one did.
  globalThis.fetch = async (u, opts) => {
    const target = new URL(u);
    if (opts.redirect === 'follow') {
      throw Object.assign(new TypeError('fetch failed'), { cause: new Error('redirect count exceeded') });
    }
    return realFetch(base + target.pathname, { ...opts, headers: { ...opts.headers, 'x-host': target.hostname } });
  };
  console.error = (m) => log.push(String(m));
});
after(() => {
  globalThis.fetch = realFetch; console.error = realError; loader.buildCookieHeaderForUrl = realBuild; server.close();
});
const get = async (path) => { requests = []; log = []; return fetchWithCookiesPlain(`https://reader.example.com${path}`); };

test('global fetch really does loop on a cookie-renewing redirect (the failure being fixed)', async () => {
  await assert.rejects(realFetch(`${base}/renew`, { redirect: 'follow' }), (e) => /redirect count exceeded/.test(e.cause?.message || ''));
});

test('a session renewed by redirect is read, with the new cookie replacing the stale one', async () => {
  assert.equal((await get('/renew')).content, 'the article');
  assert.deepEqual(requests.map((r) => r.cookie), ['login=ok; session=stale', 'login=ok; session=fresh']);
});

test('a detour through another site never carries our stored cookies there', async () => {
  assert.equal((await get('/away')).content, 'back');
  const other = requests.filter((r) => r.host === 'login.other.com');
  assert.deepEqual(other.map((r) => r.cookie), ['']);
  assert.ok(requests.filter((r) => r.host === 'reader.example.com').every((r) => !r.cookie.includes('theirs')));
});

test('a loop that sets nothing new stops at once and names the hop, never a cookie value', async () => {
  assert.equal(await get('/dead'), null);
  assert.equal(requests.length, 1);
  assert.match(log.at(-1), /redirect loop with nothing new: 302 reader\.example\.com/);
  assert.doesNotMatch(log.join('\n'), /stale|login=ok/);
});

test('a redirect to plain http is refused', async () => {
  assert.equal(await get('/plain-http'), null);
  assert.equal(requests.length, 1);
});

test('parseSetCookie: scope and expiry', () => {
  const now = Date.parse('2026-12-27T00:00:00Z');
  assert.equal(parseSetCookie('a=b; Domain=.example.com', 'reader.example.com', now).domain, 'example.com');
  assert.equal(parseSetCookie('a=b; Domain=evil.com', 'reader.example.com', now), null);
  assert.equal(parseSetCookie('a=b; Domain=com', 'reader.example.com', now), null);
  assert.equal(parseSetCookie('a=; Max-Age=0', 'h.com', now).gone, true);
  assert.equal(parseSetCookie('a=b; Expires=Wed, 01 Jan 2020 00:00:00 GMT', 'h.com', now).gone, true);
  assert.equal(parseSetCookie('a=b=c; Max-Age=60; Expires=Wed, 01 Jan 2020 00:00:00 GMT', 'h.com', now).gone, false);
  assert.equal(parseSetCookie('a=b=c', 'h.com', now).value, 'b=c');
});
