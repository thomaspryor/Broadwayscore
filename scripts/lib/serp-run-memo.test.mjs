/**
 * BRO-9733: identical SERP calls inside one run within a minute share one provider call.
 * Drives the real _serpWithChain with axios stubbed: no network, no spend.
 * Run: node --test scripts/lib/serp-run-memo.test.mjs
 */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

globalThis.__SERP_RUN_MEMO_TEST__ = true;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serp-run-memo-'));
process.env.SCRAPINGDOG_API_KEY = 'sd-test';
process.env.SCRAPER_USE_SCRAPINGDOG = '1';
process.env.BD_SERP_CACHE_DISABLED = '1'; // isolate the in-run memo from the 24h disk cache
process.env.BD_SERP_NEGATIVE_CACHE_DIR = path.join(tmp, 'neg');
process.env.SCRAPER_SPEND_LEDGER_PATH = path.join(tmp, 'ledger.jsonl');
process.env.BD_BREAKER_STATE_PATH = path.join(tmp, 'bd.json');
process.env.SD_BREAKER_STATE_PATH = path.join(tmp, 'sd.json');
process.env.SB_BREAKER_STATE_PATH = path.join(tmp, 'sb.json');
delete process.env.SCRAPINGBEE_API_KEY;
delete process.env.SCRAPER_SPEND_PURPOSE;
delete process.env.SERP_RUN_MEMO_DISABLED;

const require = createRequire(import.meta.url);
// Fixture shows.json so no shared guard reads live data (live-data-lane, BRO-8107).
const { useShowsFixture: setShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', setShowsFixture([]));
const axios = require('axios');
let sdCalls = 0;
let sdFails = false;
let sdEmpty = false;
const ORGANIC = [{ title: 'Review', link: 'https://www.nytimes.com/2026/12/01/theater/x-review.html', snippet: '' }];
const stub = async (url) => {
  const u = String(url);
  if (u.includes('scrapingdog')) {
    sdCalls++;
    if (sdFails) { const e = new Error('Request failed with status code 500'); e.response = { status: 500, data: {} }; throw e; }
    const rows = sdEmpty ? [] : ORGANIC;
    return { status: 200, data: { organic_results: rows, organic_data: rows } };
  }
  return { status: 200, data: { organic_results: [], organic_data: [] } };
};
axios.get = stub; axios.post = stub;

const ud = require('./url-discovery.js');
const chain = ud._serpWithChainForTests;
const log = () => {};
const run = (q, emptyAuthoritative = true, dateRange = null, chainOpts = {}) =>
  chain(q, '', '', log, dateRange, false, undefined, undefined, emptyAuthoritative, null, 0, chainOpts);

beforeEach(() => { sdCalls = 0; sdFails = false; sdEmpty = false; ud._resetSerpRunMemoForTests(); delete process.env.SERP_RUN_MEMO_DISABLED; });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('same query twice in a row reaches Scrapingdog once', async () => {
  const a = await run('site:nytimes.com "Memo Show" review');
  const b = await run('site:nytimes.com "Memo Show" review');
  assert.equal(sdCalls, 1);
  assert.deepEqual(a.results, b.results);
  b.results.push({ link: 'mutated' });
  const c = await run('site:nytimes.com "Memo Show" review');
  assert.equal(c.results.length, a.results.length, 'callers get copies, not the shared array');
  const k = Object.keys(c.results[0])[0]; const orig = c.results[0][k]; c.results[0][k] = 'mutated-row';
  const d = await run('site:nytimes.com "Memo Show" review');
  assert.equal(d.results[0][k], orig, 'row objects are copied too');
});

test('an empty answer is never reused: a review indexed seconds later must still be found', async () => {
  sdEmpty = true;
  await run('"Empty Show" review', false);
  await run('"Empty Show" review', false);
  await run('"Empty Show" review', true);
  await run('"Empty Show" review', true);
  assert.equal(sdCalls, 4);
});

test('answers never cross shows', async () => {
  const pt = require('./provider-telemetry');
  await pt.withSpendShow('show-a', () => run('"Shared Query" review'));
  await pt.withSpendShow('show-b', () => run('"Shared Query" review'));
  assert.equal(sdCalls, 2);
});

test('concurrent identical calls share one in-flight request', async () => {
  await Promise.all([run('"Parallel Show" review'), run('"Parallel Show" review'), run('"Parallel Show" review')]);
  assert.equal(sdCalls, 1);
});

test('different query, date window or press-night mode is a separate call', async () => {
  await run('"Key Show" review');
  await run('"Key Show" review ');
  await run('"Key Show" review', false);
  await run('"Key Show" review', true, { dateMin: new Date('2026-12-01'), dateMax: new Date('2026-12-30') });
  assert.equal(sdCalls, 4);
});

test('chainOpts that change the answer split the key', async () => {
  await run('"Opts Show" review');
  await run('"Opts Show" review', true, null, { resolveOpaque: true });
  await run('"Opts Show" review', true, null, { secondOpinion: false });
  assert.equal(sdCalls, 3);
  await run('"Opts Show" review', true, null, { resolveOpaque: true });
  assert.equal(sdCalls, 3, 'same options again share the answer');
});

test('every chainOpts field the chain reads is in the memo key', () => {
  const src = fs.readFileSync(new URL('./url-discovery.js', import.meta.url), 'utf8');
  const read = new Set([...src.matchAll(/chainOpts\.(\w+)/g)].map((m) => m[1]));
  const keyFn = src.slice(src.indexOf('function _runMemoKey('), src.indexOf('async function _serpWithChain('));
  for (const f of read) assert.ok(keyFn.includes(`chainOpts.${f}`), `memo key ignores chainOpts.${f}`);
});

test('failures are not memoized', async () => {
  sdFails = true;
  await run('"Failing Show" review');
  const first = sdCalls;
  await run('"Failing Show" review');
  assert.ok(sdCalls > first, 'a failed search must be retried live');
});

test('entries expire after the TTL', async () => {
  const realNow = Date.now;
  try {
    await run('"Expiry Show" review');
    Date.now = () => realNow() + ud.RUN_MEMO_TTL_MS + 1000;
    await run('"Expiry Show" review');
    assert.equal(sdCalls, 2);
  } finally { Date.now = realNow; }
});

test('off switch restores one call per search', async () => {
  process.env.SERP_RUN_MEMO_DISABLED = '1';
  await run('"Switch Show" review');
  await run('"Switch Show" review');
  assert.equal(sdCalls, 2);
});
