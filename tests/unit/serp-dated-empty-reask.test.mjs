/**
 * BRO-10189: the search provider answers dated queries "nothing found" at random and hides most links.
 * Drives the real serpQuery and searchStop with axios stubbed (no network, no spend).
 * Run: node --test tests/unit/serp-dated-empty-reask.test.mjs
 */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dated-reask-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
Object.assign(process.env, {
  SCRAPINGDOG_API_KEY: 'sd-test', SCRAPER_USE_SCRAPINGDOG: '1', SERP_NO_SB: '1',
  BD_SERP_CACHE_DIR: path.join(tmp, 'cache'), BD_SERP_NEGATIVE_CACHE_DIR: path.join(tmp, 'neg'),
  SCRAPER_SPEND_LEDGER_PATH: path.join(tmp, 'ledger.jsonl'),
  BD_BREAKER_STATE_PATH: path.join(tmp, 'bd.json'), SD_BREAKER_STATE_PATH: path.join(tmp, 'sd.json'), SB_BREAKER_STATE_PATH: path.join(tmp, 'sb.json'),
});
for (const k of ['BRIGHTDATA_TOKEN', 'SERP_QUERY_BUDGET', 'SERP_DATED_REASK', 'GITHUB_OUTPUT']) delete process.env[k];
process.argv.push('--dry-run'); // the script reads its flags at load; searchStop must never ingest here

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 'anastasia-tour-2018', title: 'Anastasia', category: 'tour', market: 'tour' }]));
const axios = require('axios');
let script = [];
let asked = [];
axios.get = axios.post = async (url, opts) => {
  if (!/scrapingdog/.test(String(url))) throw new Error(`unexpected call: ${url}`);
  asked.push(String(opts && opts.params && opts.params.query));
  const next = script.shift();
  if (!next) throw new Error('provider down');
  return { status: 200, data: { organic_results: next } };
};
const { serpQuery, getSerpQueryCount } = require('../../scripts/lib/url-discovery.js');
const { searchStop } = require('../../scripts/discover-tour-stop-reviews.js');

const hit = { link: 'https://www.dispatch.com/story/anastasia-review', title: "Theater review | 'Anastasia' at the Ohio Theatre", snippet: 'Columbus' };
const dateRange = { dateMin: new Date('2019-02-19'), dateMax: new Date('2019-04-01') };
const ask = (q, o = {}) => serpQuery(q, { dateRange, log: () => {}, ...o });
beforeEach(() => { script = []; asked = []; delete process.env.SERP_QUERY_BUDGET; });

test('a false empty is asked again, and the answer is used', async () => {
  script = [[], [hit]];
  const n = getSerpQueryCount();
  assert.equal((await ask('"Anastasia" review Columbus'))[0].url, hit.link);
  assert.equal(getSerpQueryCount() - n, 2, 'each paid ask is counted');
  script = [[], [], [], [hit]];
  assert.equal((await ask('"Anastasia" review Dayton', { emptyReasks: 3 })).length, 1);
  assert.equal(asked.length, 6);
});

test('an empty that could not be asked again is not stored as an answer, and the caller is told', async () => {
  for (const [q, setup] of [['"Anastasia" review Akron', () => { script = [[]]; }], ['"Anastasia" review Toledo', () => { script = [[]]; process.env.SERP_QUERY_BUDGET = String(getSerpQueryCount() + 1); }]]) {
    setup();
    const outcome = {};
    assert.deepEqual(await ask(q, { outcome }), []);
    assert.equal(outcome.unprovenEmpty, true, q);
    delete process.env.SERP_QUERY_BUDGET;
    script = [[hit]];
    assert.equal((await ask(q)).length, 1, `${q}: a second run must ask the provider, not the cache`);
  }
});

const show = { id: 'anastasia-tour-2018', title: 'Anastasia', market: 'tour', category: 'tour', venue: 'North American Tour', openingDate: '2018-10-09' };
const stop = { city: 'Columbus, OH', venue: 'Ohio Theatre', start: '2019-02-26', end: '2019-03-03' };
const hidden = { link: 'https://www.google.com/url?q=CAESabcdefghijklmnopqrstuvwxyz0123456789', title: hit.title, snippet: 'Columbus', displayed_link: 'https://www.dispatch.com › story' };
const run = (looked = {}, budget = { ingests: 0 }) => searchStop({ show, stop }, [show], budget, {}, Date.now() + 60000, looked, new Set());

// What the second, undated question answers here: nothing about this stop.
const elsewhere = { title: 'Anastasia tickets', link: 'https://tickets.example.com/anastasia', snippet: 'Buy now' };

test('a stop finds the review whose link the provider hid', async () => {
  script = [[hidden], [elsewhere], [hit]];
  const looked = {};
  const row = await run(looked);
  assert.deepEqual(row.ingested.map((i) => i.url), [hit.link]);
  assert.equal(row.complete, true);
  assert.equal(Object.keys(looked).length, 1);
});

test('a stop is not finished when a hidden link could not be looked up, or its page not stored', async () => {
  const city = stop.city;
  stop.city = 'Louisville, KY'; // a fresh query, so no cached answer
  script = [[{ ...hidden, title: "Theater review | 'Anastasia' in Louisville tonight" }], [elsewhere]];
  const looked = {};
  assert.equal((await run(looked)).complete, false);
  assert.deepEqual(looked, {});
  stop.city = 'Memphis, TN';
  const title = "Theater review | 'Anastasia' dazzles Memphis";
  script = [[{ ...hidden, title }], [elsewhere], [{ ...hit, title }]];
  assert.equal((await run(looked, { ingests: 80 })).complete, false);
  assert.deepEqual(looked, {}, 'looked up again next time');
  stop.city = city;
});

test('a stop whose empty answer could not be checked is not recorded as searched', async () => {
  stop.city = 'Omaha, NE';
  script = [[]];
  assert.equal((await run()).searched, false);
});
