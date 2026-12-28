// From 2026-12-27 17:24 UTC every Mail+ article failed with "redirect count exceeded": the site
// renews a stale session with Set-Cookie plus a redirect to the same page, and global fetch drops
// the new cookie (BRO-10099). Real fetch, against a local server that behaves that way.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const loader = require('../../scripts/lib/cookie-loader.js');
const real = { build: loader.buildCookieHeaderForUrl, has: loader.hasCookiesForUrl, load: loader.loadCookiesForDomain };
const MAIL = 'newspaper.dailymail.com';
const OTHER = 'reader.example.com';
const STORED = {
  [MAIL]: [{ name: 'login', value: 'ok', domain: '.dailymail.com' }, { name: 'session', value: 'stale', domain: MAIL }],
  [OTHER]: [{ name: 'theirlogin', value: 'secret', domain: OTHER }],
};
loader.hasCookiesForUrl = (u) => (STORED[new URL(u).hostname] ? new URL(u).hostname : null);
loader.loadCookiesForDomain = (d) => STORED[d] || null;
loader.buildCookieHeaderForUrl = (u) => (STORED[new URL(u).hostname] || []).map((c) => `${c.name}=${c.value}`).join('; ') || null;
const { fetchWithCookiesPlain } = require('../../scripts/lib/fetch-plain.js');
const { _resetJarsForTests } = require('../../scripts/lib/cookie-redirect-walk.js');

const realFetch = globalThis.fetch;
const realError = console.error;
let server;
let base;
let requests = [];
let log = [];
let resetOnce = false;
const FRESH = 'session=fresh; Path=/; Secure';
const has = (cookie, pair) => cookie.split('; ').includes(pair);

before(async () => {
  server = http.createServer((req, res) => {
    const cookie = req.headers.cookie || '';
    requests.push({ host: req.headers['x-host'], path: req.url, cookie });
    if (resetOnce) { resetOnce = false; req.socket.destroy(); return; }
    const redirect = (to, set = []) => { res.writeHead(302, { location: to, 'set-cookie': set }); res.end(); };
    const signedIn = has(cookie, 'session=fresh');
    if (req.url === '/dead') return redirect('/dead');
    if (req.url === '/plain-http') return redirect(`http://${MAIL}/plain-http`);
    if (signedIn) return res.end('the article');
    if (req.url === '/renew' || req.url === '/second') return redirect(req.url, [FRESH]);
    // The usual clean-up: set the new cookie, delete old ones of the same name elsewhere.
    if (req.url === '/cleanup') return redirect('/cleanup', [FRESH, 'session=; Domain=.dailymail.com; Max-Age=0', 'session=; Path=/old; Max-Age=0']);
    if (req.url === '/away') return redirect(`https://${OTHER}/in`);
    if (req.url === '/in') return redirect(`https://${MAIL}/back`, ['theirs=1; Domain=example.com']);
    if (req.url === '/back') return redirect('/away', [FRESH]);
    return res.end('home');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  // Same fetch, pointed at the local server. With "follow" the redirects stay on it too.
  globalThis.fetch = (u, opts) => {
    const target = new URL(u);
    return realFetch(base + target.pathname, { ...opts, headers: { ...opts.headers, 'x-host': target.hostname } });
  };
  console.error = (m) => log.push(String(m));
});
after(() => {
  globalThis.fetch = realFetch; console.error = realError; server.close();
  loader.buildCookieHeaderForUrl = real.build; loader.hasCookiesForUrl = real.has; loader.loadCookiesForDomain = real.load;
});
const get = async (path, { host = MAIL, keepJar = false } = {}) => {
  requests = []; log = [];
  if (!keepJar) _resetJarsForTests();
  return fetchWithCookiesPlain(`https://${host}${path}`);
};

test('a Mail+ session renewed by redirect is read in two requests, then reused for the next article', async () => {
  assert.equal((await get('/renew')).content, 'the article');
  assert.equal(requests.length, 2);
  assert.ok(has(requests[0].cookie, 'session=stale') && has(requests[0].cookie, 'login=ok'));
  assert.ok(has(requests[1].cookie, 'session=fresh') && has(requests[1].cookie, 'login=ok'));
  assert.ok(!has(requests[1].cookie, 'session=stale'));
  assert.equal((await get('/second', { keepJar: true })).content, 'the article');
  assert.equal(requests.length, 1);
});

test('any other site that loops falls back to the walk after the real "redirect count exceeded"', async () => {
  assert.equal((await get('/renew', { host: OTHER })).content, 'the article');
  assert.match(log[0], /redirect count exceeded/);
  // The next article there goes straight to the walk, with the session already renewed.
  assert.equal((await get('/second', { host: OTHER, keepJar: true })).content, 'the article');
  assert.equal(requests.length, 1);
});

test('deleting an old cookie of the same name elsewhere keeps the fresh one', async () => {
  assert.equal((await get('/cleanup')).content, 'the article');
});

test('a detour to another outlet carries neither outlet\'s sign-in', async () => {
  assert.equal((await get('/away')).content, 'the article');
  assert.deepEqual(requests.filter((r) => r.host === OTHER).map((r) => r.cookie), ['']);
  assert.ok(requests.filter((r) => r.host === MAIL).every((r) => !r.cookie.includes('theirs')));
});

test('a loop that sets nothing new stops at once and never logs a cookie value', async () => {
  assert.equal(await get('/dead'), null);
  assert.equal(requests.length, 1);
  assert.match(log.at(-1), /redirect loop with nothing new: 302 newspaper\.dailymail\.com/);
  assert.doesNotMatch(log.join('\n'), /stale|=ok/);
});

test('a connection dropped during the walk is retried once', async () => {
  _resetJarsForTests();
  resetOnce = true;
  assert.equal((await get('/renew')).content, 'the article');
});

test('a redirect to plain http is refused', async () => {
  assert.equal(await get('/plain-http'), null);
  assert.equal(requests.length, 1);
});

test('stored cookies stay on their own hosts, whichever host of the outlet is asked for first', () => {
  const { jarForUrl } = require('../../scripts/lib/cookie-redirect-walk.js');
  const stored = [
    { name: 'wide', value: '1', domain: '.dailymail.com' },
    { name: 'paper', value: '1', domain: MAIL },
    { name: 'sso', value: '1', domain: 'login.dailymail.com' },
    { name: 'only', value: '1', domain: 'dailymail.com', hostOnly: true },
  ];
  const saved = { has: loader.hasCookiesForUrl, load: loader.loadCookiesForDomain };
  loader.hasCookiesForUrl = () => 'dailymail.com';
  loader.loadCookiesForDomain = () => stored;
  try {
    for (const first of [MAIL, 'login.dailymail.com', 'www.dailymail.com']) {
      _resetJarsForTests();
      const jar = jarForUrl(`https://${first}/`);
      const names = (h) => jar.getCookieStringSync(`https://${h}/`).split('; ').map((p) => p.split('=')[0]).sort();
      assert.deepEqual(names(MAIL), ['paper', 'wide'], first);
      assert.deepEqual(names(`sub.${MAIL}`), ['wide'], first);
      assert.deepEqual(names('login.dailymail.com'), ['sso', 'wide'], first);
      assert.deepEqual(names('dailymail.com'), ['only', 'wide'], first);
    }
  } finally {
    loader.hasCookiesForUrl = saved.has; loader.loadCookiesForDomain = saved.load; _resetJarsForTests();
  }
});
