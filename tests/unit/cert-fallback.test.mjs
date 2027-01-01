import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { httpFallbackUrl, isSignedIn, gotoWithCertFallback } = createRequire(import.meta.url)('../../scripts/lib/cert-fallback.js');
const certError = new Error('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://a.com/x.html');
// Like Chromium: after a certificate failure the browser opens its own error page, and a goto before that lands is refused.
const fakePage = (fail) => ({
  seen: [], errorPagePending: false,
  async goto(u, o) {
    this.seen.push([u, o.timeout]);
    if (this.errorPagePending) throw new Error('interrupted by another navigation to "chrome-error://chromewebdata/"');
    const e = fail(u);
    if (e) { this.errorPagePending = true; throw e; }
    return { url: u };
  },
  async waitForURL(rx) { assert.ok(rx.test('chrome-error://chromewebdata/')); this.errorPagePending = false; },
});

test('only a certificate failure on an https address falls back', () => {
  assert.equal(httpFallbackUrl('https://a.com/x.html?q=1', certError), 'http://a.com/x.html?q=1');
  assert.equal(httpFallbackUrl('https://a.com/x', new Error('net::ERR_SSL_PROTOCOL_ERROR')), 'http://a.com/x');
  assert.equal(httpFallbackUrl('https://a.com/x', new Error('net::ERR_NAME_NOT_RESOLVED')), null);
  assert.equal(httpFallbackUrl('https://a.com/x', new Error('Timeout 30000ms exceeded')), null);
  assert.equal(httpFallbackUrl('http://a.com/x', certError), null);
  assert.equal(httpFallbackUrl(null, certError), null);
  assert.equal(httpFallbackUrl('https://a.com/x', null), null);
});

test('the page is loaded over http with the same options', async () => {
  const page = fakePage((u) => (u.startsWith('https:') ? certError : null));
  const res = await gotoWithCertFallback(page, 'https://a.com/x', { timeout: 5 });
  assert.equal(res.url, 'http://a.com/x');
  assert.deepEqual(page.seen, [['https://a.com/x', 5], ['http://a.com/x', 5]]);
});

test('other failures are thrown after one try', async () => {
  const page = fakePage(() => new Error('net::ERR_CONNECTION_REFUSED'));
  await assert.rejects(gotoWithCertFallback(page, 'https://a.com/x', { timeout: 5 }), /CONNECTION_REFUSED/);
  assert.equal(page.seen.length, 1);
});

test('a site we are signed in to is never retried over http', async () => {
  const page = fakePage((u) => (u.startsWith('https:') ? certError : null));
  await assert.rejects(gotoWithCertFallback(page, 'https://a.com/x', { timeout: 5 }, { signedIn: true }), /ERR_CERT/);
  assert.equal(page.seen.length, 1);
});

test('a login or a subscriber cookie counts as signed in; a free site\'s stray cookie does not', () => {
  assert.equal(isSignedIn({ email: 'x' }, null), true);
  assert.equal(isSignedIn(null, 'telegraph.co.uk'), true);
  assert.equal(isSignedIn(null, 'curtainup.com'), false);
  assert.equal(isSignedIn(null, null), false);
});
