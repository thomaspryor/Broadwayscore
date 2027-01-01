import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { selectRegistryOutlets } = require('../../scripts/lib/gather-registry-outlets');

const registry = { outlets: {
  'off-off-online': { tier: 3 },
  'front-row-center': { tier: 3 },
  'tv-and-city': { tier: 3 },
  stageandcinema: { tier: 3, region: 'us' },
  'exeunt-magazine': { tier: 2 },
  'unrelated-blog': { tier: 3 },
  'london-only': { tier: 2, region: 'london' },
} };
const ids = category => selectRegistryOutlets(registry, category).map(o => o.id);

test('off-broadway includes census outlets without widening to unrelated blogs', () => {
  const selected = ids('off-broadway');
  for (const id of ['off-off-online', 'front-row-center', 'stageandcinema', 'tv-and-city', 'exeunt-magazine']) assert.ok(selected.includes(id), id);
  assert.ok(!selected.includes('unrelated-blog'));
  assert.ok(!selected.includes('london-only'));
});

test('off-broadway census outlets precede a crowded tier 3 within the budget', () => {
  const outlets = {};
  for (let i = 0; i < 100; i++) outlets[`tier2-${i}`] = { tier: 2 };
  for (let i = 0; i < 160; i++) outlets[`aaa-${i}`] = { tier: 3, region: 'us' };
  Object.assign(outlets, registry.outlets);
  const selected = selectRegistryOutlets({ outlets }, 'off-broadway')
    .sort((a, b) => a.tier - b.tier); // Same stable sort as the SERP caller.
  for (const id of ['off-off-online', 'front-row-center', 'stageandcinema', 'tv-and-city']) {
    const index = selected.findIndex(outlet => outlet.id === id);
    assert.ok(index >= 0 && index < 150, id);
  }
});

test('other markets keep their existing selection', () => {
  assert.deepEqual(ids('broadway').sort(), ['exeunt-magazine', 'stageandcinema']);
  assert.deepEqual(ids('west-end'), ['london-only']);
});

// Selecting the outlet was not enough: the date-filtered search missed reviews
// Google cannot date (Exeunt, Stage and Cinema, Off-Off-Online).
const { shouldRetryUndated } = require('../../scripts/lib/serp-undated-retry');
const base = { category: 'off-broadway', closingDate: '2026-05-10', startDate: '2026-04-24', hasDateRange: true, now: Date.parse('2026-12-29') };

test('date-blind census outlets get one undated retry on off-broadway shows', () => {
  for (const outletId of ['exeunt-magazine', 'stageandcinema', 'off-off-online']) {
    assert.equal(shouldRetryUndated({ ...base, outletId }), true, outletId);
    assert.equal(shouldRetryUndated({ ...base, outletId, category: 'broadway' }), false);
    assert.equal(shouldRetryUndated({ ...base, outletId, hasDateRange: false }), false);
  }
  assert.equal(shouldRetryUndated({ ...base, outletId: 'nytimes' }), false);
});

test('shows closed over three years ago still retry every outlet', () => {
  assert.equal(shouldRetryUndated({ ...base, outletId: 'nytimes', category: 'broadway', closingDate: '2020-01-01' }), true);
});

test('the off-broadway retry stays off where another production could slip in', () => {
  const b = { ...base, outletId: 'exeunt-magazine' };
  assert.equal(shouldRetryUndated({ ...b, callerDateRange: true }), false);
  assert.equal(shouldRetryUndated({ ...b, hasSameTitleShow: true }), false);
  assert.equal(shouldRetryUndated({ ...b, startDate: '2027-03-01', closingDate: null }), false);
  assert.equal(shouldRetryUndated({ ...b, startDate: null }), false);
  assert.equal(shouldRetryUndated({ ...b, hasPriorRuns: true }), false);
  assert.equal(shouldRetryUndated({ ...b, env: { SERP_UNDATED_RETRY_DISABLED: '1' } }), false);
});

// The real discoverCorrectUrl with the search provider stubbed (no network, no spend).
const fs = require('node:fs');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ob-census-discovery-'));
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
async function discover(t, { showId, outletId, criticName = 'Unknown', dated = [], undated = [], options = {} }) {
  const asked = [];
  t.mock.method(axios, 'get', async (url, opts) => {
    if (!/scrapingdog/.test(String(url))) throw new Error(`unexpected call: ${url}`);
    const isDated = /\bafter:\d/.test(opts.params.query); // how this provider carries the date filter
    asked.push({ query: opts.params.query, isDated });
    return { status: 200, data: { organic_results: isDated ? dated : undated } };
  });
  t.mock.method(axios, 'post', async url => { throw new Error(`unexpected call: ${url}`); });
  const url = await discoverCorrectUrl({ showId, outletId, outlet: outletId, criticName, source: 'serp-discovery', url: '' }, 'sb-test', { log: () => {}, ...options });
  return { url, undatedAsks: asked.filter(a => !a.isDated).length };
}

// Rows Google returned on 2027-01-01 (the URL year follows the fixture's opening).
const EXEUNT = { link: 'https://exeuntnyc.com/reviews/review-the-door-slams-a-glass-trembles-at-la-mama/', title: 'Review: The Door Slams, A Glass Trembles at La MaMa - Exeunt NYC', snippet: 'La MaMa Downstairs' };
const OFFOFF = { link: `https://www.offoffonline.com/offoffonline/${openYear}/4/25/the-bad-daters`, title: 'The Bad Daters — Off Off Online', snippet: 'Humor and hardship are tightly interwoven in The Bad Daters' };
const OFFOFF_TAG = { link: 'https://www.offoffonline.com/offoffonline/tag/The+Bad+Daters', title: 'The Bad Daters — Offoffonline — Off Off Online', snippet: '' };
const ELSEWHERE = { link: 'https://www.theaterscene.net/plays/the-door-slams-a-glass-trembles/', title: 'The Door Slams, A Glass Trembles Review - TheaterScene.net', snippet: '' };

test('discovery finds the Exeunt review only the undated search returns', async t => {
  const r = await discover(t, { showId: 'door-slams', outletId: 'exeunt-magazine', undated: [EXEUNT] });
  assert.deepEqual(r, { url: EXEUNT.link, undatedAsks: 1 });
});

test('off-domain answers, with or without a critic name, do not stop the undated retry', async t => {
  for (const criticName of ['Unknown', 'Loren Noveck']) {
    const r = await discover(t, { showId: 'door-slams', outletId: 'exeunt-magazine', criticName, dated: [ELSEWHERE], undated: [EXEUNT] });
    assert.equal(r.url, EXEUNT.link, criticName);
  }
});

test('discovery accepts an Off-Off-Online review whose headline and URL never say review', async t => {
  const r = await discover(t, { showId: 'bad-daters', outletId: 'off-off-online', undated: [OFFOFF_TAG, OFFOFF] });
  assert.equal(r.url, OFFOFF.link);
});

test('discovery makes no undated search for other outlets, shared titles or a caller window', async t => {
  const window = { dateRange: { dateMin: new Date(day(-64)), dateMax: new Date(day(-50)) } };
  for (const o of [{ showId: 'door-slams', outletId: 'nytimes' }, { showId: 'twice-told', outletId: 'exeunt-magazine' }, { showId: 'door-slams', outletId: 'exeunt-magazine', options: window }]) {
    assert.deepEqual(await discover(t, { ...o, undated: [EXEUNT] }), { url: null, undatedAsks: 0 }, JSON.stringify(o));
  }
});

test('the undated retry does not take an earlier staging of the title', async t => {
  const old = { ...OFFOFF, link: OFFOFF.link.replace(`/${openYear}/`, `/${openYear - 2}/`) };
  assert.equal((await discover(t, { showId: 'bad-daters', outletId: 'off-off-online', undated: [old] })).url, null);
  assert.equal((await discover(t, { showId: 'bad-daters', outletId: 'off-off-online', undated: [old, OFFOFF] })).url, OFFOFF.link);
});

const { isCensusReviewUrl, SOURCES } = require('../../scripts/lib/outlet-census-sources');
test('a URL alone proves a review only at a source whose every such page is one', () => {
  assert.ok(isCensusReviewUrl('off-off-online', `${OFFOFF.link}?utm_source=x`));
  assert.ok(!isCensusReviewUrl('off-off-online', OFFOFF_TAG.link));
  // Real news posts at the same address shape as the site's reviews.
  assert.ok(!isCensusReviewUrl('front-row-center', 'https://thefrontrowcenter.com/2026/10/august-wilsons-seven-guitars-set-to-open/'));
  assert.ok(!isCensusReviewUrl('broadway-and-me', 'https://broadwayandme.blogspot.com/2026/12/happy-holidays.html'));
  assert.ok(!isCensusReviewUrl('nobody', OFFOFF.link));
  // Opting another source in needs the same check of its whole listing first.
  assert.deepEqual(Object.keys(SOURCES).filter(id => SOURCES[id].urlProvesReview), ['off-off-online']);
});

// Google lists no page for some Front Row Center reviews; its own collector must read them.
// Live 2027-01-01: The Door Slams review carries only category 2 (Featured), not 1 (Reviews).
const { SITES, postsUrl, isOtherProductionPost } = require('../../scripts/scrape-wp-theater-blogs');
test('the Front Row Center collector asks for Featured reviews too, never the news blog', () => {
  const asked = id => new URL(postsUrl(SITES.find(s => s.id === id), 3)).searchParams;
  assert.equal(asked('front-row-center').get('categories'), '1,2');
  assert.equal(asked('front-row-center').get('categories_exclude'), '3');
  assert.equal(asked('front-row-center').get('page'), '3');
  assert.equal(asked('theater-life').get('categories'), '2');
  assert.equal(asked('theater-life').get('categories_exclude'), null);
});

test('the collector refuses a post from outside a dated run, and keeps a late review', () => {
  const hamlet = { id: 'hamlet-2009', openingDate: '2009-10-06', closingDate: '2009-12-06', category: 'broadway' };
  const palJoey = { id: 'pal-joey-2008', openingDate: '2008-12-18', closingDate: '2009-03-01', category: 'broadway' };
  assert.equal(isOtherProductionPost(hamlet, '2026-05-03T10:00:00'), true);
  assert.equal(isOtherProductionPost(hamlet, '2009-10-07T10:00:00'), false);
  assert.equal(isOtherProductionPost(palJoey, '2009-03-29T10:00:00'), false, 'stored Theater Life review, four weeks after closing');
  assert.equal(isOtherProductionPost({ ...hamlet, closingDate: null }, '2026-05-03'), false, 'a show with no closing date may still be running');
});
