// BRO-8813: WSJ never takes the plain-HTTPS cookie route (it only ever returns the
// paywall teaser or a 401 there, even with valid cookies), a short WSJ body is a
// teaser, and the cookie health check judges WSJ by the browser auth test so a
// teaser can never file a "re-login" card again (BRO-8270).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const R = require('./wsj-route.js');
const { pageChainOrder } = require('./scraper.js');
const { fetchWithCookiesPlain } = require('./fetch-plain.js');
const H = require('../check-cookie-health.js');
const { findCookieFailures, findCookieHealthy } = require('./cookie-expiry-alert.js');
const { laneFetchPage } = require('./opening-night-lane/browserbase-fetch.js');

const WSJ = 'https://www.wsj.com/articles/smash-review-an-inside-broadway-musical-bdcafc62';

test('isBrowserOnlyUrl: wsj.com and subdomains only', () => {
  assert.equal(R.isBrowserOnlyUrl(WSJ), true);
  assert.equal(R.isBrowserOnlyUrl('https://wsj.com/x'), true);
  assert.equal(R.isBrowserOnlyUrl('https://www.nytimes.com/x'), false);
  assert.equal(R.isBrowserOnlyUrl('https://notwsj.com/x'), false);
  assert.equal(R.isBrowserOnlyUrl('not a url'), false);
});

test('fetchPage chain: a WSJ url with cookies never gets the cookies-plain tier', () => {
  const flags = { hasCookies: true, preferPlaywright: false, isBroadwayWorld: false, isPublicSite: false, skips: new Set(), useScrapingdog: true, hasBdToken: true, sbAllowed: true };
  assert.ok(!pageChainOrder({ ...flags, url: WSJ }).includes('cookies-plain'));
  assert.equal(pageChainOrder({ ...flags, url: 'https://www.ft.com/content/x' })[0], 'cookies-plain', 'other cookie outlets keep it');
});

test('fetchWithCookiesPlain refuses a WSJ url before any network call', async () => {
  const realFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called++; return new Response('x', { status: 200 }); };
  const realErr = console.error; console.error = () => {};
  try {
    assert.equal(await fetchWithCookiesPlain(WSJ), null);
    assert.equal(called, 0);
  } finally { globalThis.fetch = realFetch; console.error = realErr; }
});

test('opening-night lane: a WSJ url goes straight to the logged-in browser, no free cookie-plain try', async () => {
  const calls = [];
  const fetchPage = async (u, o) => { calls.push(o && o.tiers); return { content: 'teaser' }; };
  const browserbase = { available: () => true, fetch: async () => ({ content: '<full/>' }) };
  const got = await laneFetchPage({ fetchPage, browserbase, isFullPage: () => true })(WSJ, {});
  assert.equal(got.content, '<full/>');
  assert.deepEqual(calls, [], 'fetchPage (cookies-plain) was not called');
});

test('a sub-1500-char WSJ body is a teaser (not scoreable); 1500+ is full', () => {
  assert.equal(R.WSJ_TEASER_MAX_CHARS, 1500);
  assert.equal(R.isWsjTeaserBody('x'.repeat(597)), true);
  assert.equal(R.isWsjTeaserBody('x'.repeat(1499)), true);
  assert.equal(R.isWsjTeaserBody('x'.repeat(1500)), false);
  assert.equal(R.classifyWsjBody('x'.repeat(597), WSJ), 'teaser');
  assert.equal(R.classifyWsjBody('x'.repeat(5646), WSJ), 'full');
  assert.equal(R.classifyWsjBody('x', 'https://www.ft.com/x'), 'not-wsj');
});

test('cookie health: WSJ live check uses the browser route, not plain HTTPS', () => {
  const c = H.CRITICAL_OUTLETS.wsj;
  assert.equal(c.liveRoute, 'browser');
  assert.notEqual(c.proxyBlocked, true);
  assert.equal(c.browserProbe.script, 'recover-wsj-browser.js');
  assert.deepEqual(c.browserProbe.args, ['--auth-only']);
});

test('cookie health: browser probe output maps to pass / fail / unverified', () => {
  assert.equal(H.browserProbeToResult({ code: 0, stdout: "Auth test PASSED — 5646 chars, title: \"'Smash' Review\"" }).status, 'pass');
  assert.equal(H.browserProbeToResult({ code: 1, stderr: 'Auth test FAILED: only 597 chars' }).status, 'fail');
  // a bot check / missing article / 404 on the probe page is not the login failing (ship-check finding)
  for (const e of ['Auth test FAILED: DataDome challenge detected', 'Auth test FAILED: No article element found', 'Auth test FAILED: HTTP 404']) {
    const r = H.browserProbeToResult({ code: 1, stderr: e });
    assert.equal(r.status, 'warn', e);
    assert.deepEqual(findCookieFailures([{ name: 'wsj', layer: 3, isCritical: true, ...r }], 1), [], e);
  }
  const crash = H.browserProbeToResult({ code: 1, stderr: 'lock held by recover-nyt-browser' });
  assert.equal(crash.status, 'warn');
  assert.notEqual(crash.unverifiable, true, 'an unfinished probe must not close a live card');
  assert.equal(H.browserProbeToResult({ code: null, timedOut: true }).status, 'warn');
});

test('cookie health on CI: WSJ live is unverified: files no card and closes none', async () => {
  let ran = 0;
  const r = await H.checkLiveAccessBrowser('wsj', H.CRITICAL_OUTLETS.wsj, { available: false, run: async () => { ran++; } });
  assert.equal(ran, 0);
  assert.equal(r.status, 'warn');
  assert.deepEqual(findCookieFailures([r], 1), [], 'no re-login card filed');
  assert.deepEqual(findCookieHealthy([r], 1), [], 'CI cannot close a card the Mac browser probe opened');
  assert.equal(H.browserProbeAvailable({ GITHUB_ACTIONS: 'true' }, 'darwin'), false);
  assert.equal(H.browserProbeAvailable({}, 'darwin'), true);
});

test('cookie health on the Mac: a passing browser probe is a pass; only a browser FAILED files a card', async () => {
  const pass = await H.checkLiveAccessBrowser('wsj', H.CRITICAL_OUTLETS.wsj, { available: true, run: async () => ({ code: 0, stdout: 'Auth test PASSED — 5646 chars' }) });
  assert.equal(pass.status, 'pass');
  const fail = await H.checkLiveAccessBrowser('wsj', H.CRITICAL_OUTLETS.wsj, { available: true, run: async () => ({ code: 1, stderr: 'Auth test FAILED: only 400 chars' }) });
  assert.equal(findCookieFailures([fail], 1).length, 1);
});

test('the scorer\'s WSJ completeness floor never admits a teaser (inline-score / lane gate)', () => {
  const { HARD_PAYWALL_FLOORS, assessPaywallCompleteness } = require('./paywall-completeness.js');
  assert.ok(HARD_PAYWALL_FLOORS['wsj.com'] >= R.WSJ_TEASER_MAX_CHARS);
  const teaser = 'The new Broadway musical opens with a bang. '.repeat(13); // ~570 chars
  assert.equal(R.isWsjTeaserBody(teaser), true);
  const a = assessPaywallCompleteness(teaser, WSJ);
  assert.notEqual(a && a.tier, 'complete', JSON.stringify(a));
});

test('gap recovery: a WSJ link is a login wall up front (no fetch, no no_free_tier), so Bright Data is skipped and the browser gets it', async () => {
  const S = require('./gap-strategies.js');
  const UF = require('./gap-url-find.js');
  let fetches = 0;
  const deps = {
    freeTiersForUrl: () => [], // WSJ: Playwright domain-skipped + cookies-plain dropped
    fetchPage: async () => { fetches++; throw new Error('All scraping methods failed'); },
    isNotFoundHtml: () => false, extractArticleText: () => null, listCaptureTimestamps: async () => [],
  };
  const r = await S.refetchFree({ url: WSJ }, deps);
  assert.equal(r.reason, 'login_required');
  assert.equal(fetches, 0);
  const got = await UF.fetchCandidateText(WSJ, { allowBd: true, subscriberOutlet: true }, deps);
  assert.equal(fetches, 0, `no paid fetch: ${JSON.stringify(got.tried)}`);
  assert.equal(UF.walledFetchReason(got.tried), 'login_required');
  // a non-WSJ host with no free tier is unchanged
  assert.equal((await S.refetchFree({ url: 'https://www.broadwayworld.com/x' }, deps)).reason, 'no_free_tier');
});

test('fetchPage no longer invents a 401 for WSJ (a dead link is not a login wall)', () => {
  const src = require('node:fs').readFileSync(new URL('./scraper.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /authRefusedStatus = 401/);
});
