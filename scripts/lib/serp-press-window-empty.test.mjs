/**
 * BRO-9733: an empty SERP answer for a show inside its press-night window is never written to or served from the
 * 24h cache, even for emptyAuthoritative (routine) callers. Outside the window, empties still cache as before.
 * Drives the real _serpWithChain with axios stubbed: no network, no spend.
 */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serp-pw-empty-'));
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
fs.writeFileSync(path.join(tmp, 'shows.json'), JSON.stringify([
  { id: 'opening-now-2026', title: 'Opening Now', category: 'broadway', status: 'open', openingDate: day(0) },
  { id: 'opened-long-ago-2025', title: 'Long Ago', category: 'broadway', status: 'open', openingDate: '2025-03-01' },
]));
process.env.SERP_PRESS_WINDOW_SHOWS_PATH = path.join(tmp, 'shows.json');
process.env.SCRAPINGDOG_API_KEY = 'sd-test';
process.env.SCRAPER_USE_SCRAPINGDOG = '1';
process.env.BD_SERP_CACHE_DIR = path.join(tmp, 'cache');
process.env.BD_SERP_NEGATIVE_CACHE_DIR = path.join(tmp, 'neg');
process.env.SCRAPER_SPEND_LEDGER_PATH = path.join(tmp, 'ledger.jsonl');
process.env.BD_BREAKER_STATE_PATH = path.join(tmp, 'bd.json');
process.env.SD_BREAKER_STATE_PATH = path.join(tmp, 'sd.json');
process.env.SB_BREAKER_STATE_PATH = path.join(tmp, 'sb.json');
delete process.env.SCRAPINGBEE_API_KEY;
delete process.env.SCRAPER_SPEND_PURPOSE;
delete process.env.BD_SERP_CACHE_DISABLED;
delete process.env.SERP_PRESS_WINDOW_EMPTY_GUARD_DISABLED;

const require = createRequire(import.meta.url);
// Point every shared guard at the same fixture (live-data-lane, BRO-8107).
const { useShowsFixture: setShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', setShowsFixture(JSON.parse(fs.readFileSync(process.env.SERP_PRESS_WINDOW_SHOWS_PATH, 'utf8'))));
const axios = require('axios');
let sdCalls = 0;
const stub = async (url) => {
  if (String(url).includes('scrapingdog')) sdCalls++;
  return { status: 200, data: { organic_results: [], organic_data: [] } };
};
axios.get = stub; axios.post = stub;
const { _serpWithChainForTests: chain } = require('./url-discovery.js');
const { showInPressWindow } = require('./serp-press-window-empty.js');

const run = (q) => chain(q, '', '', () => {}, null, false, undefined, undefined, true, null, 0, {});
beforeEach(() => { sdCalls = 0; delete process.env.SCRAPER_SPEND_SHOW_ID; delete process.env.SERP_PRESS_WINDOW_EMPTY_GUARD_DISABLED; });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('press-window show: empty is not cached, next call asks again', async () => {
  process.env.SCRAPER_SPEND_SHOW_ID = 'opening-now-2026';
  const a = await run('site:nytimes.com "Opening Now" review');
  assert.deepEqual(a.results, []);
  await run('site:nytimes.com "Opening Now" review');
  assert.equal(sdCalls, 2);
});

test('show long past opening: empty still caches (unchanged)', async () => {
  process.env.SCRAPER_SPEND_SHOW_ID = 'opened-long-ago-2025';
  await run('site:nytimes.com "Long Ago" review');
  await run('site:nytimes.com "Long Ago" review');
  assert.equal(sdCalls, 1);
});

test('a stale cached empty is not served once the show is in its window', async () => {
  process.env.SERP_PRESS_WINDOW_EMPTY_GUARD_DISABLED = '1';
  process.env.SCRAPER_SPEND_SHOW_ID = 'opening-now-2026';
  await run('site:variety.com "Opening Now" review'); // written to cache with the guard off
  delete process.env.SERP_PRESS_WINDOW_EMPTY_GUARD_DISABLED;
  await run('site:variety.com "Opening Now" review');
  assert.equal(sdCalls, 2);
});

test('showInPressWindow: pure check on the stored opening date', () => {
  assert.equal(showInPressWindow({ id: 'x', category: 'broadway', status: 'open', openingDate: day(0) }), true);
  assert.equal(showInPressWindow({ id: 'y', category: 'broadway', status: 'open', openingDate: '2025-03-01' }), false);
  assert.equal(showInPressWindow(null), false);
  assert.equal(showInPressWindow({ id: 'z', category: 'off-broadway', status: 'open', openingDate: day(-2) }), true, 'opening window tail');
  assert.equal(showInPressWindow({ id: 'w', category: 'off-broadway', status: 'open', openingDate: day(-10) }), false);
  assert.equal(showInPressWindow({ id: 'v', category: 'off-broadway', status: 'open' }), false, 'undated shows unchanged');
});
