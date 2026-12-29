import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { siblingRunForCandidate } = require('../../scripts/lib/serp-sibling-run');
const shows = [
  { id: 'old', title: 'A Number', openingDate: '2020-02-19' },
  { id: 'new', title: 'A Number', openingDate: '2022-02-01' },
  { id: 'other', title: 'Another', openingDate: '2020-02-19' },
];
test('rejects a candidate dated by a sibling opening', () => {
  assert.equal(siblingRunForCandidate(shows[1], shows, '2020-02-19'), 'old');
  assert.equal(siblingRunForCandidate(shows[1], shows, 'February 19th, 2020'), 'old');
});
test('keeps the target run and unrelated or missing dates', () => {
  for (const date of ['2022-02-02', '2010-01-01', null, 'nonsense']) {
    assert.equal(siblingRunForCandidate(shows[1], shows, date), null);
  }
});
test('does not reject tours or a declared prior run', () => {
  assert.equal(siblingRunForCandidate({ ...shows[1], category: 'tour' }, shows, '2020-02-19'), null);
  assert.equal(siblingRunForCandidate({ ...shows[1], priorRuns: [{ openingDate: '2020-02-19', closingDate: '2020-03-14' }] }, shows, '2020-02-19'), null);
});

// RULE21 / BRO-10163: exercise the provider mappers AND the discovery loop.
// Synthetic provider responses prove date handling, not live date availability.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serp-sibling-run-'));
const fixtureShows = [
  { id: 'a-number-off-west-end-2020', title: 'A Number', category: 'off-west-end',
    venue: 'Bridge Theatre', openingDate: '2020-02-19', closingDate: '2020-03-14' },
  { id: 'a-number-west-end-2022', title: 'A Number', category: 'west-end',
    venue: 'The Old Vic', openingDate: '2022-02-01', closingDate: '2022-03-19' },
];
fs.writeFileSync(path.join(tmp, 'shows.json'), JSON.stringify({ shows: fixtureShows }));
const testEnv = {
  SHOWS_JSON_PATH: path.join(tmp, 'shows.json'),
  SCRAPINGDOG_API_KEY: 'sd-test-only', SCRAPER_USE_SCRAPINGDOG: '1',
  SCRAPER_SPEND_LEDGER_PATH: path.join(tmp, 'ledger.jsonl'),
  BD_BREAKER_STATE_PATH: path.join(tmp, 'bd.json'),
  SD_BREAKER_STATE_PATH: path.join(tmp, 'sd.json'),
  SB_BREAKER_STATE_PATH: path.join(tmp, 'sb.json'),
  BD_SERP_CACHE_DISABLED: '1', SERP_RUN_MEMO_DISABLED: '1',
  SD_CAPS_DISABLED: '1', SB_CAPS_DISABLED: '1', BD_CAPS_DISABLED: '1',
  // Exercise the legacy SB mapper too; production keeps ScrapingBee disabled.
  SB_MARKET_GATE_DISABLED: '1', BD_SERP_ASYNC_FALLBACK: '0',
  SERP_PREFETCH_VALIDATOR: undefined, SERP_NO_SB: undefined,
  SERP_QUERY_BUDGET: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(testEnv).map(key => [key, process.env[key]]));
for (const [key, value] of Object.entries(testEnv)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const axios = require('axios');
const scraper = require('../../scripts/lib/scraper.js');
const discoveryPath = require.resolve('../../scripts/lib/url-discovery.js');
const review = {
  showId: fixtureShows[1].id, outletId: 'standard', criticName: 'Nick Curtis',
  source: 'serp-recovery', url: '',
};
// No venue, cast or year clues: only the explicit dates distinguish the runs.
const oldResult = {
  url: 'https://www.standard.co.uk/culture/theatre/a-number-review-first.html',
  title: 'A Number review', description: 'Nick Curtis reviews A Number.',
};
const newResult = { ...oldResult,
  url: 'https://www.standard.co.uk/culture/theatre/a-number-review-second.html' };

function stubProvider(t, provider, rows) {
  const { _enableScrapingBeeForTests } = require('../../scripts/lib/sb-switch.js');
  _enableScrapingBeeForTests(provider === 'scrapingbee');
  t.after(() => _enableScrapingBeeForTests(false));
  process.env.SCRAPER_USE_SCRAPINGDOG = provider === 'scrapingdog' ? '1' : '0';
  process.env.BD_SERP_ASYNC_FALLBACK = provider === 'brightdata-async' ? '1' : '0';
  delete require.cache[discoveryPath];
  const calls = [];
  t.mock.method(scraper, 'checkScrapingdogQuotaOnce', () => {});
  t.mock.method(scraper, 'checkScrapingBeeCredits', () => {});
  t.mock.method(axios, 'get', async url => {
    calls.push(String(url));
    assert.ok(['scrapingdog', 'scrapingbee'].includes(provider));
    assert.ok(String(url).includes(provider));
    return { status: 200, data: { organic_results: rows } };
  });
  t.mock.method(axios, 'post', async url => {
    calls.push(String(url));
    assert.equal(String(url), 'https://api.brightdata.com/request');
    if (provider === 'brightdata-async') throw new Error('Stubbed unlocker failure');
    assert.equal(provider, 'brightdata');
    return { status: 200, data: { organic: rows } };
  });
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(String(url));
    assert.equal(provider, 'brightdata-async');
    const endpoint = new URL(url);
    assert.equal(endpoint.hostname, 'api.brightdata.com');
    assert.ok(['/serp/req', '/serp/get_result'].includes(endpoint.pathname));
    return { ok: true, status: 200, json: async () => endpoint.pathname === '/serp/req'
      ? { response_id: 'fixture-response' } : { organic: rows } };
  });
  return { ...require(discoveryPath), calls };
}

for (const provider of ['scrapingdog', 'scrapingbee', 'brightdata', 'brightdata-async']) {
  for (const field of ['date', 'published_date']) {
    test(`real discovery skips the sibling and selects the target via ${provider} ${field}`, async t => {
      const { discoverCorrectUrl, calls } = stubProvider(t, provider, [
        { ...oldResult, [field]: 'Feb 19, 2020' },
        { ...newResult, [field]: 'Feb 2, 2022' },
      ]);
      const messages = [];
      assert.deepEqual(await discoverCorrectUrl(review, 'sb-test-only', {
        forceHistorical: true, returnMetadata: true,
        brightDataKey: provider.startsWith('brightdata') ? 'bd-test-only' : '',
        preferSpeed: provider === 'scrapingbee', log: message => messages.push(message),
      }), { url: newResult.url, serpTitle: newResult.title });
      assert.equal(calls.length, provider === 'brightdata-async' ? 3 : 1);
      assert.ok(messages.some(message => message.includes(`SERP date clusters with sibling ${fixtureShows[0].id}`)));
    });
  }
}

test('real discovery retains an otherwise acceptable undated result', async t => {
  const { discoverCorrectUrl, calls } = stubProvider(t, 'scrapingdog', [oldResult, newResult]);
  assert.equal(await discoverCorrectUrl(review, 'sb-test-only', {
    forceHistorical: true, log: () => {},
  }), oldResult.url);
  assert.equal(calls.length, 1);
});
