// BRO-10471: an on-site page that does not name the show must not stop the undated retry.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { rowsThatCouldAnswer } = require('../../scripts/lib/serp-undated-retry');

// The real discoverCorrectUrl with the search provider stubbed (no network, no spend).
const fs = require('node:fs');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'serp-unrelated-'));
// Dates are relative to today: a fixed run would turn into a long-closed show, which follows other rules.
const day = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const OPENED = day(-60);
const openYear = Number(OPENED.slice(0, 4));
const row = (id, title, extra = {}) => ({ id, title, category: 'off-broadway', venue: 'La MaMa', openingDate: OPENED, closingDate: day(-44), ...extra });
fs.writeFileSync(path.join(tmp, 'shows.json'), JSON.stringify({ shows: [
  row('bad-daters', 'The Bad Daters'),
  row('door-slams', 'The Door Slams, A Glass Trembles'),
  row('twice-told', 'Twice Told Tale'), row('twice-told-old', 'Twice Told Tale', { openingDate: '2015-01-01', closingDate: '2015-02-01' }),
] }));
const testEnv = {
  SHOWS_JSON_PATH: path.join(tmp, 'shows.json'), SCRAPINGDOG_API_KEY: 'sd-test', SCRAPER_USE_SCRAPINGDOG: '1', SERP_NO_SB: '1',
  SCRAPER_SPEND_LEDGER_PATH: path.join(tmp, 'ledger.jsonl'), BD_SERP_CACHE_DISABLED: '1', SERP_RUN_MEMO_DISABLED: '1', SD_CAPS_DISABLED: '1',
  BD_BREAKER_STATE_PATH: path.join(tmp, 'bd.json'), SD_BREAKER_STATE_PATH: path.join(tmp, 'sd.json'), SB_BREAKER_STATE_PATH: path.join(tmp, 'sb.json'),
  BRIGHTDATA_TOKEN: undefined, SERP_QUERY_BUDGET: undefined, SERP_UNDATED_RETRY_DISABLED: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(testEnv).map(k => [k, process.env[k]]));
const setEnv = env => { for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
setEnv(testEnv);
after(() => { setEnv(savedEnv); fs.rmSync(tmp, { recursive: true, force: true }); });

const axios = require('axios');
const { discoverCorrectUrl } = require('../../scripts/lib/url-discovery');

/** dated / undated: the rows Google returns with and without the date filter. */
async function discover(t, { showId, outletId, criticName = 'Unknown', url: onFile = '', dated = [], undated = [], options = {} }) {
  const asked = [];
  t.mock.method(axios, 'get', async (url, opts) => {
    if (!/scrapingdog/.test(String(url))) throw new Error(`unexpected call: ${url}`);
    const isDated = /\bafter:\d/.test(opts.params.query); // how this provider carries the date filter
    asked.push({ query: opts.params.query, isDated });
    return { status: 200, data: { organic_results: isDated ? dated : undated } };
  });
  t.mock.method(axios, 'post', async url => { throw new Error(`unexpected call: ${url}`); });
  const url = await discoverCorrectUrl({ showId, outletId, outlet: outletId, criticName, source: 'serp-discovery', url: onFile }, 'sb-test', { log: () => {}, ...options });
  return { url, undatedAsks: asked.filter(a => !a.isDated).length };
}

const REVIEW = { link: 'https://exeuntnyc.com/reviews/review-the-door-slams-a-glass-trembles-at-la-mama/', title: 'Review: The Door Slams, A Glass Trembles at La MaMa - Exeunt NYC', snippet: '' };
const PHOTO = { link: 'https://exeuntnyc.com/reviews/review-moby-dick/attachment/moby-dick-2/', title: 'Moby Dick photo - Exeunt NYC', snippet: 'Loren Noveck' };
const OTHER = { link: 'https://exeuntnyc.com/reviews/review-moby-dick/', title: 'Review: Moby Dick - Exeunt NYC', snippet: 'Loren Noveck reviews' };

test('an unrelated on-site page does not stop the undated retry', async (t) => {
  for (const page of [PHOTO, OTHER]) {
    const r = await discover(t, { showId: 'door-slams', outletId: 'exeunt-magazine', criticName: 'Loren Noveck', dated: [page], undated: [REVIEW] });
    assert.deepEqual(r, { url: REVIEW.link, undatedAsks: 1 }, page.link);
  }
});

test('a dated answer that names the show is taken without a second search', async (t) => {
  const r = await discover(t, { showId: 'door-slams', outletId: 'exeunt-magazine', dated: [OTHER, REVIEW] });
  assert.deepEqual(r, { url: REVIEW.link, undatedAsks: 0 });
});

test('a snippet mention, or the show named only off-site, does not stop the retry', async (t) => {
  const mention = { ...OTHER, snippet: 'Also playing: The Door Slams, A Glass Trembles' };
  const offsite = { link: 'https://playbill.com/article/the-door-slams-a-glass-trembles-review', title: 'The Door Slams, A Glass Trembles', snippet: '' };
  for (const dated of [[mention], [OTHER, offsite]]) {
    const r = await discover(t, { showId: 'door-slams', outletId: 'exeunt-magazine', dated, undated: [REVIEW] });
    assert.deepEqual(r, { url: REVIEW.link, undatedAsks: 1 });
  }
});

test('the link already on file is no answer, so the undated retry still runs', async (t) => {
  const other = { ...REVIEW, link: 'https://exeuntnyc.com/reviews/the-door-slams-a-glass-trembles-second-look/' };
  const r = await discover(t, { showId: 'door-slams', outletId: 'exeunt-magazine', url: REVIEW.link, dated: [REVIEW], undated: [other] });
  assert.deepEqual(r, { url: other.link, undatedAsks: 1 });
});

test('only a row on the site, named in its address, and not a photo page counts', () => {
  const fns = { onDomain: (u) => u.includes('exeuntnyc.com'), urlNamesShow: (u) => u.includes('door-slams') || u.includes('moby-dick') };
  const photo = { link: 'https://exeuntnyc.com/reviews/review-door-slams/attachment/a/' };
  assert.deepEqual(rowsThatCouldAnswer([REVIEW, photo, { link: 'https://playbill.com/door-slams' }], fns), [REVIEW]);
  for (const path of ['tag/door-slams', 'category/door-slams', 'search?q=door-slams', 'uploads/door-slams.jpg']) {
    assert.deepEqual(rowsThatCouldAnswer([{ link: `https://exeuntnyc.com/${path}` }], fns), [], path);
  }
  assert.deepEqual(rowsThatCouldAnswer([REVIEW], { ...fns, isNonReview: () => true }), []);
});
