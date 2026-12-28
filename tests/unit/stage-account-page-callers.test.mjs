// BRO-10119: The Stage can answer a saved login with the reader's account page (name in <title>).
// Every script that loads it with cookies must refuse that page before it is read, saved or logged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
process.env.THESTAGE_COOKIES = Buffer.from(JSON.stringify([{ name: 's', value: '1', domain: '.thestage.co.uk', path: '/' }])).toString('base64');
for (const k of Object.keys(process.env)) if (k.startsWith('COOKIES_BUNDLE_')) delete process.env[k];

const { isStageAccountPage, refuseStageAccountHtml } = require('../../scripts/lib/archive-first.js');

const URL_ = 'https://www.thestage.co.uk/reviews/some-show-review';
const NAME = 'Jane Reader';
const ACCOUNT = `<html><head><title>${NAME}</title><link rel="canonical" href="https://www.thestage.co.uk/"></head><body>Account</body></html>`;

async function withFetch(body, fn) {
  const real = globalThis.fetch;
  const logs = [];
  const { log, warn, error } = console;
  console.log = console.warn = console.error = (...a) => logs.push(a.join(' '));
  globalThis.fetch = async () => new Response(body, { status: 200 });
  try { return { result: await fn(), logs: logs.join('\n') }; }
  finally { globalThis.fetch = real; Object.assign(console, { log, warn, error }); }
}

test('the refusal never repeats page text, and leaves other sites alone', () => {
  assert.throws(() => refuseStageAccountHtml(URL_, ACCOUNT), (e) => /account page/.test(e.message) && !e.message.includes(NAME));
  assert.equal(isStageAccountPage('https://www.thestage.co.uk/', ACCOUNT), true);
  assert.equal(refuseStageAccountHtml('https://example.com/a', ACCOUNT), ACCOUNT);
});

test('fetchPage does not return the account page, with or without skipVerify', async () => {
  const { fetchPage } = require('../../scripts/lib/scraper.js');
  for (const skipVerify of [false, true]) {
    const { result, logs } = await withFetch(ACCOUNT, () =>
      fetchPage(URL_, { tiers: ['cookies-plain'], skipVerify }).then((r) => r, () => null));
    assert.equal(result, null);
    assert.match(logs, /account page/);
    assert.doesNotMatch(logs, new RegExp(NAME));
  }
});

test('the browser adapter (recover-thestage-browser, gap recovery) returns neither title nor html', async () => {
  const { extractThestage } = require('../../scripts/lib/browser-outlet-adapters.js');
  const page = {
    goto: async () => ({ status: () => 200 }), waitForTimeout: async () => {}, waitForLoadState: async () => {},
    content: async () => ACCOUNT, title: async () => NAME, url: () => URL_, evaluate: async () => false,
  };
  const out = await extractThestage(page, URL_);
  assert.match(out.error, /account page/);
  assert.equal(out.authWall, true);
  assert.equal(out.html, undefined);
  assert.equal(out.title, undefined);
});

test('the opening-night lane Browserbase read refuses it', async () => {
  const { createBrowserbaseFetcher } = require('../../scripts/lib/opening-night-lane/browserbase-fetch.js');
  const context = { addCookies: async () => {}, newPage: async () => ({ close: async () => {} }) };
  const bb = createBrowserbaseFetcher({
    createSession: async () => ({ connectUrl: 'x', id: '1' }),
    connect: async () => ({ contexts: () => [context], close: async () => {}, on: () => {} }),
    readPage: async () => ({ html: ACCOUNT, status: 200 }),
    env: { BROWSERBASE_API_KEY: 'k', BROWSERBASE_PROJECT_ID: 'p' },
    cookiesFor: () => [{ name: 's', value: '1', domain: '.thestage.co.uk' }],
  });
  await assert.rejects(bb.fetch(URL_), /account page/);
});

test('the lane login fallback hands the adapter HTML, and refuses the account page', async () => {
  const { theStageCookieFetch } = require('../../scripts/lib/opening-night-lane/west-end-adapters.js');
  const ok = '<html><head><title>Round-up</title></head></html>';
  assert.equal((await withFetch(ok, () => theStageCookieFetch(URL_))).result, ok);
  await assert.rejects(withFetch(ACCOUNT, () => theStageCookieFetch(URL_)), /account page/);
});

test('a refused round-up does not stop the lane reading the next candidate, and is reported if none works', async () => {
  const { theStageAdapter } = require('../../scripts/lib/opening-night-lane/west-end-adapters.js');
  const base = 'https://www.thestage.co.uk/review-round-ups/';
  const listing = `<a href="${base}hamlet-review-round-up">a</a><a href="${base}hamlet-review-round-up-old-vic">b</a>`;
  const fetched = [];
  const gate = '<html><title>x</title>create a free account</html>';
  const adapter = theStageAdapter({ fetchGated: async (u) => refuseStageAccountHtml(u, ACCOUNT) });
  await assert.rejects(adapter.discover({
    show: { id: 'hamlet-2026', title: 'Hamlet' },
    fetchText: async (u) => { if (u.endsWith('review-round-ups')) return listing; fetched.push(u); return u.endsWith('old-vic') ? '<html></html>' : gate; },
  }), /account page/);
  assert.equal(fetched.length, 2);
});

// The scripts with their own cookie fetch or browser cannot be driven without running the CLI:
// pin the refusal at the line that reads the page.
const PINNED = {
  'scripts/gather-reviews.js': /refuseStageAccountHtml\(tsUrl, await tsPage\.content\(\)\)/,
  'scripts/opening-night-poller.js': /refuseStageAccountHtml\(roundupUrl, await page\.content\(\)\)/,
  'scripts/sweep-we-aggregators.js': /if \(require\('\.\/lib\/archive-first'\)\.isStageAccountPage\(url, html\)\)/,
  'scripts/recollect-for-scores.js': /refuseStageAccountHtml\(url, await page\.content\(\)\)/,
  'scripts/recover-explicit-ratings.js': /refuseStageAccountHtml\(url, await resp\.text\(\)\)/,
  'scripts/recover-login-page-reviews.js': /refuseStageAccountHtml\(url, await resp\.text\(\)\)/,
  'scripts/backfill-review-dates.js': /refuseStageAccountHtml\(url, resp\.data\)/,
  'scripts/backfill-network-tier-dates.js': /refuseStageAccountHtml\(url, resp\.data\)/,
  'scripts/collect-review-texts.js': /refuseStageAccountPage\(url, \{ html: await bbPage\.content\(\) \}\)/,
};
// Covered by one of the behaviour tests above, or by tests/unit/thestage-fetch for the round-up scraper.
const COVERED = {
  'scripts/lib/scraper.js': 'fetchPage test',
  'scripts/lib/browser-outlet-adapters.js': 'adapter test',
  'scripts/recover-thestage-browser.js': 'reads through the adapter',
  'scripts/lib/opening-night-lane/browserbase-fetch.js': 'lane Browserbase test',
  'scripts/lib/opening-night-lane/west-end-adapters.js': 'lane login test',
  'scripts/scrape-thestage-roundups.js': 'roundupPageOrThrow',
  'scripts/lib/thestage-fetch.js': 'roundupPageOrThrow',
};
// Load cookies but never save or log a Stage page.
const EXEMPT = new Set([
  'scripts/check-cookie-health.js', 'scripts/renew-cookies.js', 'scripts/lib/cookie-browser-probe.js', // detect the page themselves
  'scripts/export-cookies.js', 'scripts/lib/cookie-loader.js', 'scripts/lib/cookie-redirect-walk.js', 'scripts/lib/fetch-plain.js', // transport
  'scripts/newspapers-com-extract.js', 'scripts/wsj-crawl-theater-review-index.js', 'scripts/recover-wsj-browser.js', 'scripts/recover-wsj-subscriber.js',
  'scripts/recover-nyt-browser.js', 'scripts/recover-newyorker-browser.js', 'scripts/recover-wapo-browser.js', 'scripts/recover-thetimes-browser.js', // other outlets
  'scripts/visual-qa.mjs', 'scripts/visual-identical.mjs', 'scripts/visual-record.mjs', // our own site
]);

test('each script that reads with its own cookies refuses the page at the read', () => {
  for (const [file, re] of Object.entries(PINNED)) assert.match(readFileSync(join(ROOT, file), 'utf8'), re, file);
});

test('a new cookie-loading script must say how it refuses the account page', () => {
  const loads = /\b(loadCookiesForDomain|loadCookiesByFileKey|buildCookieHeader\w*|fetchWithCookiesPlain|addCookies)\s*\(/;
  const unknown = readdirSync(join(ROOT, 'scripts'), { recursive: true })
    .map((f) => `scripts/${String(f).replaceAll('\\', '/')}`)
    .filter((f) => /\.(js|mjs|ts)$/.test(f) && !/\.test\.|\/node_modules\//.test(f))
    .filter((f) => loads.test(readFileSync(join(ROOT, f), 'utf8')))
    .filter((f) => !PINNED[f] && !COVERED[f] && !EXEMPT.has(f));
  assert.deepEqual(unknown, [], 'add refuseStageAccountHtml() where the page is read, then list the file in PINNED');
});
