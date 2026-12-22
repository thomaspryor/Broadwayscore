// LIVE-DATA-LANE: reads data/shows.json and data/critic-registry.json through the real lane/scraper modules. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-8920 acceptance: exercise the real lane adapter, fetch wrapper and scraper.
// Only the HTTP transports are replaced. No provider keys or live requests.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { dtliAdapter, fetchTextFrom } = require('./opening-night-lane/discovery');
const { laneFetchPage } = require('./opening-night-lane/browserbase-fetch');
const HOME = 'https://didtheylikeit.com/';
const SHOW_URL = `${HOME}shows/the-rehearsal-play/`;
const REVIEW = 'https://www.theatermania.com/reviews/the-rehearsal-play/';
const HOME_HTML = `<html><head><title>Did They Like It? - Official Site</title></head>
<body><a href="${SHOW_URL}">The Rehearsal Play</a>
${'<p>Invented homepage copy for the opening night lane transport test.</p>'.repeat(10)}</body></html>`;
const SHOW_HTML = `<html><head><link rel="canonical" href="${SHOW_URL}"></head><body>
<div class="review-item"><p class="paragraph">An invented review excerpt for this test.</p>
<a href="${REVIEW}" class="review-item-button">Read Full Review</a></div></body></html>`;
let scraper, calls, scratch, restore, directResponse, sdStatus;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-dtli-'));
  const env = {
    SCRAPINGDOG_API_KEY: 'test-key', SCRAPER_USE_SCRAPINGDOG: '1', BRIGHTDATA_TOKEN: 'test-key',
    SCRAPINGBEE_API_KEY: '', SD_CAPS_DISABLED: '1', BD_CAPS_DISABLED: '1', SCRAPER_RUN_MEMO_DISABLED: 'true',
    SCRAPER_SPEND_LEDGER_PATH: path.join(scratch, 'spend.jsonl'),
    SCRAPER_URL_MISMATCH_AUDIT_PATH: path.join(scratch, 'mismatches.json'),
  };
  const oldEnv = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  const oldFetch = global.fetch, oldGet = https.get, oldRequest = https.request;
  restore = () => {
    global.fetch = oldFetch; https.get = oldGet; https.request = oldRequest;
    for (const [k, v] of Object.entries(oldEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(scratch, { recursive: true, force: true });
  };
  Object.assign(process.env, env);
  delete require.cache[require.resolve('./scraper')];
  scraper = require('./scraper');
  calls = []; sdStatus = 200;
  const bodyFor = url => url === HOME ? HOME_HTML : SHOW_HTML;
  directResponse = url => new Response(bodyFor(url));
  global.fetch = async (url, opts) => {
    calls.push({ tier: 'direct', url });
    assert.ok(opts.signal, 'free fetch has a deadline');
    return directResponse(url);
  };
  const response = (callback, status, body) => {
    const res = new EventEmitter(); res.statusCode = status; res.headers = {};
    process.nextTick(() => { callback(res); res.emit('data', body); res.emit('end'); });
  };
  https.get = (url, opts, callback) => {
    const api = new URL(url);
    assert.ok(['api.scrapingdog.com', 'app.scrapingdog.com'].includes(api.hostname));
    const req = new EventEmitter(); req.destroy = () => {};
    if (api.pathname === '/account') response(callback, 200, '{}');
    else {
      const target = api.searchParams.get('url');
      calls.push({ tier: 'scrapingdog', url: target });
      response(callback, sdStatus, sdStatus === 200 ? bodyFor(target) : 'Not found');
    }
    return req;
  };
  https.request = (url, opts, callback) => {
    assert.equal(new URL(url).hostname, 'api.brightdata.com');
    const req = new EventEmitter(); req.destroy = () => {};
    req.end = body => {
      const target = JSON.parse(body).url;
      calls.push({ tier: 'brightdata', url: target });
      response(callback, 200, bodyFor(target));
    };
    return req;
  };
});

afterEach(async () => { try { await scraper.cleanup(); } finally { restore(); } });

test('DTLI lane discovers the same review with two free reads and no paid calls', async () => {
  const fetchText = fetchTextFrom(laneFetchPage({ fetchPage: scraper.fetchPage }));
  const rows = await dtliAdapter().discover({ show: { title: 'The Rehearsal Play' }, fetchText });
  assert.deepEqual(rows.map(r => r.url), ['https://theatermania.com/reviews/the-rehearsal-play']);
  assert.deepEqual(calls, [{ tier: 'direct', url: HOME }, { tier: 'direct', url: SHOW_URL }]);
});

for (const url of [HOME, SHOW_URL]) {
  test(`${url}: challenge tries direct, prepaid Scrapingdog, then Bright Data`, async () => {
    directResponse = () => new Response('<html><title>Just a moment...</title></html>');
    sdStatus = 404;
    const result = await laneFetchPage({ fetchPage: scraper.fetchPage })(url);
    assert.equal(result.source, 'brightdata');
    assert.deepEqual(calls.map(c => c.tier), ['direct', 'scrapingdog', 'brightdata']);
    assert.ok(calls.every(c => c.url === url));
  });
}

for (const [name, makeResponse] of [
  ['forbidden', () => new Response('Forbidden', { status: 403 })],
  ['truncated', () => new Response(HOME_HTML.replace('</html>', ''))],
  ['missing show links', () => new Response(HOME_HTML.replace(SHOW_URL, '/about/'))],
  ['wrong title', () => new Response(HOME_HTML.replace('Did They Like It? - Official Site', 'Attention Required! | Cloudflare'))],
  ['network error', () => { throw new Error('fetch failed'); }],
  ['redirect to login', () => ({ status: 200, url: `${HOME}login/`, text: async () => HOME_HTML })],
  ['redirect to another host', () => ({ status: 200, url: 'https://example.com/', text: async () => HOME_HTML })],
]) {
  test(`unusable DTLI homepage (${name}) keeps the prepaid fallback`, async () => {
    directResponse = makeResponse;
    const result = await laneFetchPage({ fetchPage: scraper.fetchPage })(HOME);
    assert.equal(result.source, 'scrapingdog');
    assert.equal(result.content, HOME_HTML);
    assert.deepEqual(calls.map(c => c.tier), ['direct', 'scrapingdog']);
  });
}

test('www homepage uses the same free route', async () => {
  directResponse = () => new Response(HOME_HTML);
  assert.equal((await scraper.fetchPage('https://www.didtheylikeit.com/')).source, 'direct');
  assert.deepEqual(calls.map(c => c.tier), ['direct']);
});

test('synthetic lane rehearsal preserves discovery and publishing behavior', async () => {
  restore(); // The rehearsal talks to its own local HTTP server.
  const { runRehearsal } = require('./opening-night-lane/rehearsal');
  const { buildSyntheticFixture } = require('./opening-night-lane/rehearsal-fixture');
  const result = await runRehearsal({ fixture: buildSyntheticFixture() });
  assert.equal(result.pass, true, JSON.stringify(result.verdict.failures));
  assert.equal(result.summary.live, 34);
  assert.equal(result.checks.bystandersSurvived, true);
});
