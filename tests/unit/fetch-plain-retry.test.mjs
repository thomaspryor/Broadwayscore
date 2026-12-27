// A dropped connection to the Mail+ reader failed three poller runs on 2026-12-27 with only
// "fetch failed" in the log (BRO-9923). One retry, and the reason is printed.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const loader = require('../../scripts/lib/cookie-loader.js');
const realBuild = loader.buildCookieHeaderForUrl;
loader.buildCookieHeaderForUrl = () => 'a=b';
const { fetchWithCookiesPlain } = require('../../scripts/lib/fetch-plain.js');
const realFetch = globalThis.fetch;
const realError = console.error;
afterEach(() => { globalThis.fetch = realFetch; console.error = realError; loader.buildCookieHeaderForUrl = realBuild; });

// Not a Mail+ page: those walk redirects themselves (cookie-redirect-walk.test.mjs).
const URL_ = 'https://www.example.com/theatre/review/1';
const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
const page = { status: 200, url: URL_, text: async () => 'body' };
function stub(steps) {
  const seen = { calls: 0, log: [] };
  console.error = (m) => seen.log.push(m);
  globalThis.fetch = async () => { const s = steps[seen.calls++]; if (s instanceof Error) throw s; return s; };
  return seen;
}

test('a dropped connection is retried once, and its reason is logged', async () => {
  const seen = stub([dropped(), page]);
  assert.equal((await fetchWithCookiesPlain(URL_)).content, 'body');
  assert.equal(seen.calls, 2);
  assert.match(seen.log[0], /ECONNRESET/);
});

test('a second drop gives up', async () => {
  const seen = stub([dropped(), dropped(), page]);
  assert.equal(await fetchWithCookiesPlain(URL_), null);
  assert.equal(seen.calls, 2);
});

test('an HTTP refusal is not retried', async () => {
  const seen = stub([{ status: 403 }, page]);
  assert.equal(await fetchWithCookiesPlain(URL_), null);
  assert.equal(seen.calls, 1);
});
