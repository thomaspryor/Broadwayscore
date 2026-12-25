/**
 * BRO-8721: review link search threw away 72% of search results (Google's
 * opaque click tokens) and used over-strict queries. Covers:
 *   - serp-opaque-resolve.js: which tokens are worth a resolve, the paced
 *     no-follow GET, the pause on Google's interstitial, the per-search limit;
 *   - url-discovery chain: with urlFind the Scrapingdog tokens come back as real
 *     links (in rank order) and the 2026-12-03 Leopoldstadt review is found;
 *     without it nothing changes; an incomplete resolution is never cached;
 *     press-night flows never resolve;
 *   - URL_FIND query variants (title + critic surname, then title alone) and the
 *     snippet review signal.
 * Run: node --test scripts/lib/serp-opaque-recall.test.mjs
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serp-opaque-recall-'));
process.env.SCRAPINGDOG_API_KEY = 'sd-test';
process.env.SCRAPER_USE_SCRAPINGDOG = '1';
process.env.BD_SERP_CACHE_DIR = path.join(tmp, 'serp-cache');
process.env.SCRAPER_SPEND_LEDGER_PATH = path.join(tmp, 'ledger.jsonl');
process.env.BD_BREAKER_STATE_PATH = path.join(tmp, 'bd-breaker.json');
process.env.SD_BREAKER_STATE_PATH = path.join(tmp, 'sd-breaker.json');
process.env.SB_BREAKER_STATE_PATH = path.join(tmp, 'sb-breaker.json');
delete process.env.SCRAPER_SPEND_PURPOSE;
delete process.env.SERP_QUERY_BUDGET;
delete process.env.SERP_OPAQUE_RESOLVE;
delete process.env.SERP_OPAQUE_RESOLVE_MAX;

const require = createRequire(import.meta.url);
// Fixture shows.json (never the live file): the chain looks the show up by id.
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([
  { id: 'leopoldstadt-2022', title: 'Leopoldstadt', slug: 'leopoldstadt-2022', venue: 'Longacre Theatre', openingDate: '2022-10-02', closingDate: '2023-07-02', previewsStartDate: '2022-09-14', status: 'closed', type: 'play', season: '2022-2023', isRevival: false, category: 'broadway', market: 'broadway', cast: [{ name: 'Jesse Aaronson', role: 'Aaron' }], creativeTeam: [{ name: 'Patrick Marber', role: 'Director' }, { name: 'Tom Stoppard', role: 'Playwright' }] },
]));
const axios = require('axios');
const R = require('./serp-opaque-resolve');
const ud = require('./url-discovery');
const UF = require('./gap-url-find');

// ---- fixtures: the shape Scrapingdog returned on 2026-12-03 -----------------
const REVIEW = 'https://www.newyorker.com/magazine/2022/10/17/tom-stoppard-resurrects-the-past-in-leopoldstadt';
const tok = (n) => `https://www.google.com/url?opi=89978449&url=CAESmQEBxCJF${n}xyz&sa=U&ved=2ahU&usg=AOvVaw${n}`;
const GOTO = '/goto?url=CAESiQEBxCJF1xQPkGMEK-pu8Qs4Up&gsessionid=abc';
const SD_ORGANIC = [
  { title: 'Leopoldstadt | The New Yorker', displayed_link: 'https://www.newyorker.com › goings-on-about-town › theatre', snippet: 'Goings on about town.', link: 'https://www.newyorker.com/goings-on-about-town/theatre/leopoldstadt-10-24-22' },
  { title: 'Tom Stoppard Resurrects the Past in “Leopoldstadt” | The New Yorker', displayed_link: 'https://www.newyorker.com › magazine › 2022/10/17 › tom-stoppard-resurrects-t...', snippet: "A crowded portrait of a glittering prewar Jewish milieu exorcises the playwright's own ghosts, Helen Shaw writes.", link: tok(1) },
  { title: 'Tom Stoppard | The New Yorker', displayed_link: 'https://www.newyorker.com › tag › tom-stoppard', snippet: 'The long journey to “Leopoldstadt”.', link: tok(2) },
  { title: 'Culture Desk', displayed_link: 'https://www.newyorker.com › culture', snippet: 'Unrelated piece about a museum.', link: tok(3) },
];
const TARGETS = { [tok(1)]: REVIEW, [tok(2)]: 'https://www.newyorker.com/tag/tom-stoppard', [tok(3)]: 'https://www.newyorker.com/culture/museum' };

// Google's side of a token GET: 302 + Location, or the 200 interstitial.
let googleMode = '302';
const gets = [];
const fakeFetch = async (url, opts) => {
  gets.push({ url, redirect: opts && opts.redirect });
  if (googleMode === '200') return { status: 200, headers: new Map() };
  const loc = TARGETS[url] || `https://www.newyorker.com/magazine/other/${encodeURIComponent(url.slice(-12))}`;
  return { status: 302, headers: { get: (h) => (h.toLowerCase() === 'location' ? loc : null) } };
};
globalThis.fetch = fakeFetch;
const noSleep = { fetchImpl: fakeFetch, sleep: async () => {} };

let sdOrganic = [];
const sdQueries = [];
axios.get = async (url, cfg) => {
  if (String(url).includes('scrapingdog')) { sdQueries.push(cfg && cfg.params && cfg.params.query); return { status: 200, data: { organic_results: sdOrganic } }; }
  return { status: 200, data: { organic_results: [] } };
};
axios.post = async () => ({ status: 200, data: { organic: [] } });

beforeEach(() => {
  R.resetOpaqueResolveState();
  googleMode = '302';
  gets.length = 0;
  sdQueries.length = 0;
  sdOrganic = SD_ORGANIC;
  fs.rmSync(path.join(tmp, 'serp-cache'), { recursive: true, force: true });
});

// ---- pure policy ----------------------------------------------------------
test('worthResolving: needs the quoted title (or 2 plain terms); index breadcrumbs never', () => {
  const q = 'site:newyorker.com "Leopoldstadt" Broadway review 2022';
  assert.equal(R.worthResolving({ title: SD_ORGANIC[1].title, snippet: SD_ORGANIC[1].snippet, displayed_link: SD_ORGANIC[1].displayed_link }, q), true);
  assert.equal(R.worthResolving({ title: 'Tom Stoppard', snippet: 'Leopoldstadt', displayed_link: 'https://www.newyorker.com › tag › tom-stoppard' }, q), false, 'tag page');
  assert.equal(R.worthResolving({ title: 'Culture Desk', snippet: 'museum', displayed_link: '' }, q), false, 'unrelated');
  assert.equal(R.worthResolving({ title: 'Stoppard returns', snippet: 'Leopoldstadt at the Longacre', displayed_link: '' }, 'site:newyorker.com Leopoldstadt Stoppard'), true);
  assert.equal(R.worthResolving({ title: 'Stoppard returns', snippet: 'a new play', displayed_link: '' }, 'site:newyorker.com Leopoldstadt Stoppard'), false, 'one of two plain terms');
  assert.deepEqual(R.queryTerms('(site:a.com OR site:b.com) "Jitney" West End review 2022 Isobel Lewis after:2022-01-01'), { phrases: ['jitney'], words: ['isobel', 'lewis'] });
});

test('resolveToken: no-follow GET, reads Location; relative /goto is sent to google.com', async () => {
  assert.deepEqual(await R.resolveToken(tok(1), noSleep), { url: REVIEW, why: 'resolved' });
  assert.equal(gets[0].redirect, 'manual');
  const g = await R.resolveToken(GOTO, noSleep);
  assert.equal(g.why, 'resolved');
  assert.ok(gets[1].url.startsWith('https://www.google.com/goto?url=CAES'));
  assert.equal(R.acceptableTarget('https://www.google.com/search?q=x'), false);
  assert.equal(R.acceptableTarget('/goto?url=CAES'), false);
});

test('resolveToken: the interstitial pauses resolution (no hammering), memo still answers', async () => {
  await R.resolveToken(tok(1), noSleep); // memoised
  googleMode = '200';
  assert.equal((await R.resolveToken(tok(2), noSleep)).why, 'interstitial');
  const before = gets.length;
  assert.equal((await R.resolveToken(tok(3), noSleep)).why, 'breaker');
  assert.equal(gets.length, before, 'no GET while paused');
  assert.equal((await R.resolveToken(tok(1), noSleep)).url, REVIEW, 'memo');
});

test('resolveToken: a slot further than MAX_WAIT_MS away is skipped, not queued', async () => {
  let t = 1000000;
  const deps = { fetchImpl: fakeFetch, sleep: async () => {}, now: () => t };
  const n = Math.floor(R.MAX_WAIT_MS / R.GAP_MS) + 1;
  for (let i = 0; i < n; i++) assert.equal((await R.resolveToken(`${tok(1)}&i=${i}`, deps)).why, 'resolved');
  assert.equal((await R.resolveToken(`${tok(1)}&i=busy`, deps)).why, 'busy');
});

test('resolveOpaqueResults: order kept, only relevant tokens, at most PER_SEARCH_MAX GETs', async () => {
  const rows = SD_ORGANIC.map((r) => ({ url: r.link, title: r.title, snippet: r.snippet, displayed_link: r.displayed_link }));
  const rr = await R.resolveOpaqueResults(rows, 'site:newyorker.com "Leopoldstadt"', noSleep);
  assert.equal(rr.resolved, 1);
  assert.equal(rr.results[1].url, REVIEW);
  assert.ok(R.isOpaqueToken(rr.results[2].url), 'tag page left as a token');
  const many = Array.from({ length: 6 }, (_, i) => ({ url: `${tok(1)}&k=${i}`, title: 'Leopoldstadt review', snippet: '' }));
  await R.resolveOpaqueResults(many, '"Leopoldstadt"', noSleep);
  assert.equal(gets.length, 1 + R.PER_SEARCH_MAX);
});

// ---- the real chain, axios stubbed ---------------------------------------
const LEO = { showId: 'leopoldstadt-2022', outletId: 'newyorker', outlet: 'The New Yorker', url: '', criticName: 'Vinson Cunningham' };
const quiet = { log: () => {}, brightDataKey: 'bd' };

test('RED before BRO-8721: urlFind finds the Leopoldstadt review hidden behind a token', async () => {
  const url = await ud.discoverCorrectUrl(LEO, 'sb', { ...quiet, urlFind: true });
  assert.equal(url, REVIEW);
});

test('without urlFind the chain is unchanged: tokens dropped, no GET to Google', async () => {
  const url = await ud.discoverCorrectUrl(LEO, 'sb', { ...quiet });
  assert.notEqual(url, REVIEW);
  assert.equal(gets.length, 0);
});

test('press-night flows (emptyAuthoritative:false / preferSpeed) never resolve', async () => {
  await ud.discoverCorrectUrl(LEO, 'sb', { ...quiet, urlFind: true, emptyAuthoritative: false });
  await ud.discoverCorrectUrl(LEO, 'sb', { ...quiet, urlFind: true, preferSpeed: true });
  assert.equal(gets.length, 0);
});

test('an incomplete resolution (Google throttled) is not cached; the next ask resolves', async () => {
  googleMode = '200';
  assert.notEqual(await ud.discoverCorrectUrl(LEO, 'sb', { ...quiet, urlFind: true }), REVIEW);
  R.resetOpaqueResolveState();
  googleMode = '302';
  const n = sdQueries.length;
  assert.equal(await ud.discoverCorrectUrl(LEO, 'sb', { ...quiet, urlFind: true }), REVIEW);
  assert.ok(sdQueries.length > n, 'asked live again, not served the thin cached answer');
});

// ---- URL_FIND query variants + snippet signal -----------------------------
test('urlFindVariantQuery: no review/Broadway/year words; surname then bare', () => {
  const a = { siteClause: 'site:newyorker.com', serpTitle: 'Leopoldstadt', outletName: 'The New Yorker', criticName: 'Vinson Cunningham' };
  assert.equal(ud.urlFindVariantQuery('surname', a), 'site:newyorker.com "Leopoldstadt" Cunningham');
  assert.equal(ud.urlFindVariantQuery('bare', a), 'site:newyorker.com "Leopoldstadt"');
  assert.equal(ud.urlFindVariantQuery('surname', { ...a, criticName: '' }), null);
  assert.equal(ud.urlFindVariantQuery('bare', { ...a, siteClause: '' }), '"Leopoldstadt" "The New Yorker"');
  assert.deepEqual(UF.serpQueryVariants({}), ['surname', 'bare']);
  assert.deepEqual(UF.serpQueryVariants({ GAP_URL_FIND_SERP_VARIANTS: '0' }), []);
});

test('snippetSignalsReview: review words or the critic full name', () => {
  assert.equal(ud.snippetSignalsReview(SD_ORGANIC[1].snippet, 'Helen Shaw'), true);
  assert.equal(ud.snippetSignalsReview('A crowded portrait ... Helen Shaw writes.', 'Helen Shaw'), true);
  assert.equal(ud.snippetSignalsReview('A crowded portrait of a milieu.', 'Shaw'), false, 'surname alone is not enough');
  assert.equal(ud.snippetSignalsReview('', 'Helen Shaw'), false);
});

test('runMethod SERP: first query, then surname, then bare; stops at the first hit', async () => {
  const calls = [];
  const deps = { discoverCorrectUrl: async (r, sb, o) => { calls.push(o.queryVariant || 'primary'); assert.equal(o.urlFind, true); return o.queryVariant === 'surname' ? REVIEW : null; } };
  const res = await UF.runMethod('SERP', { review: { showId: 'leopoldstadt-2022', outletId: 'newyorker', criticName: 'Vinson Cunningham' }, title: 'Leopoldstadt', profile: { hosts: ['newyorker.com'], prefixes: [] }, hosts: ['newyorker.com'], allowPaid: true, serpKeys: { scrapingBeeKey: 'sb' } }, deps);
  assert.deepEqual(calls, ['primary', 'surname']);
  assert.equal(res.candidates[0].url, REVIEW);
});

test('runMethod SERP: an outage stops the variants (never three paid asks into a dead provider)', async () => {
  const calls = [];
  const deps = { discoverCorrectUrl: async (r, sb, o) => { calls.push(o.queryVariant || 'primary'); return '__SERP_UNAVAILABLE__'; } };
  const res = await UF.runMethod('SERP', { review: { showId: 'x-2022', outletId: 'newyorker' }, title: 'X', profile: { hosts: ['newyorker.com'], prefixes: [] }, hosts: [], allowPaid: true, serpKeys: { scrapingBeeKey: 'sb' } }, deps);
  assert.deepEqual(calls, ['primary']);
  assert.equal(res.error, 'serp_unavailable');
});

// ---- review-fix follow-ups (ship-check) -----------------------------------
test('SERP "nothing found" written before SERP_POLICY re-runs SERP only; new rows stand', () => {
  const methods = { SERP: 'no_candidates', SLUG_GUESS: 'no_candidates' };
  const row = (detail) => ({ strategy: 'URL_FIND', outcome: 'no_evidence', ts: '2026-12-03T00:00:00Z', runId: 'r', detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, methods, ...detail } });
  const old = UF.urlFindProgress([row({})], ['SERP', 'SLUG_GUESS']);
  assert.deepEqual(old.missing, ['SERP']);
  const fresh = UF.urlFindProgress([row({ serpPolicy: UF.SERP_POLICY })], ['SERP', 'SLUG_GUESS']);
  assert.deepEqual(fresh.missing, []);
});

test('runMethod SERP counts every variant as a paid search', async () => {
  const deps = { discoverCorrectUrl: async () => null };
  const res = await UF.runMethod('SERP', { review: { showId: 'x-2022', outletId: 'newyorker', criticName: 'A B' }, title: 'X', profile: { hosts: ['newyorker.com'], prefixes: [] }, hosts: [], allowPaid: true, serpKeys: { scrapingBeeKey: 'sb' } }, deps);
  assert.equal(res.paid, 3);
});

test('resolveToken: a pause opened while a search waited for its slot is honoured (no GET, no strike)', async () => {
  let t = 5000000;
  const deps = { fetchImpl: fakeFetch, now: () => t, sleep: async (ms) => { t += ms; if (ms > 0) R.__test.openFor(t, 60000); } };
  await R.resolveToken(`${tok(1)}&a`, deps); // takes the free slot
  const before = gets.length;
  assert.equal((await R.resolveToken(`${tok(1)}&b`, deps)).why, 'breaker');
  assert.equal(gets.length, before);
});

test('chain: Scrapingdog tokens left unresolved keep the fallback answer out of the cache', async () => {
  googleMode = '200';
  sdOrganic = SD_ORGANIC.slice(1, 2); // only the hidden review: unresolved
  await ud.discoverCorrectUrl(LEO, 'sb', { ...quiet, urlFind: true });
  R.resetOpaqueResolveState();
  googleMode = '302';
  const n = sdQueries.length;
  assert.equal(await ud.discoverCorrectUrl(LEO, 'sb', { ...quiet, urlFind: true }), REVIEW);
  assert.ok(sdQueries.length > n, 'asked live again');
});

test('worthResolving: off-site results are skipped when the query has site: (provider ignored the filter)', () => {
  const q = 'site:newyorker.com "Leopoldstadt" Broadway review 2022';
  assert.equal(R.worthResolving({ title: "Report From New York: Stoppard's Leopoldstadt", displayed_link: 'https://floridatheateronstage.com › report' }, q), false);
  assert.equal(R.worthResolving({ title: 'Leopoldstadt review', displayed_link: 'newyorker.com › magazine' }, q), true, 'bare host crumb');
  assert.equal(R.worthResolving({ title: 'Leopoldstadt review', displayed_link: 'https://floridatheateronstage.com › x' }, '"Leopoldstadt" review'), true, 'no site: = no host limit');
  assert.deepEqual(R.siteHosts('(site:www.ft.com OR site:thetimes.co.uk) "X"'), ['ft.com', 'thetimes.co.uk']);
});

test('BRO-9840: a throttled search still names the sites its hidden results are on, only for a caller that asks', async () => {
  googleMode = '200';
  sdOrganic = [
    { title: 'Leopoldstadt', displayed_link: 'https://TheatreWorks.org › Mainstage › leopoldst...', snippet: 'Leopoldstadt', link: tok(1) },
    { title: 'No crumb', snippet: 'x', link: tok(2) },
    { title: 'Not a site', displayed_link: 'theatreworks › events', snippet: 'x', link: tok(3) },
  ];
  const hiddenSites = [];
  const rows = await ud.serpQuery('"Leopoldstadt" tickets', { resolveOpaque: true, hiddenSites, log: () => {} });
  assert.deepEqual(rows || [], []);
  assert.deepEqual(hiddenSites, ['https://theatreworks.org/']);
});

test('BRO-9840: the 24h cache gives the hidden sites back with the answer', async () => {
  googleMode = '200';
  sdOrganic = [
    { title: 'Readable', displayed_link: 'https://a.example', snippet: 'x', link: 'https://a.example/leopoldstadt' },
    { title: 'Home', displayed_link: 'https://theatreworks.org › about', snippet: 'unrelated', link: tok(2) },
  ];
  const ask = async () => { const hiddenSites = []; const rows = await ud.serpQuery('"Leopoldstadt" tickets again', { resolveOpaque: true, hiddenSites, log: () => {} }); return [rows.length, hiddenSites]; };
  const asked = sdQueries.length;
  assert.deepEqual(await ask(), [1, ['https://theatreworks.org/']]);
  assert.deepEqual(await ask(), [1, ['https://theatreworks.org/']]);
  assert.equal(sdQueries.length, asked + 1, 'the second answer came from the cache');
});

test('BRO-8829: hiddenRows returns each dropped result with its title and breadcrumb, live and from the cache', async () => {
  googleMode = '200';
  sdOrganic = [
    { title: 'Readable', displayed_link: 'https://a.example', snippet: 'x', link: 'https://a.example/leopoldstadt' },
    { title: 'Home', displayed_link: 'https://theatreworks.org › about', snippet: 'unrelated', link: tok(2) },
  ];
  const row = { title: 'Home', snippet: 'unrelated', displayed_link: 'https://theatreworks.org › about' };
  const plain = await ud.serpQuery('"Leopoldstadt" hidden rows', { resolveOpaque: true, log: () => {} });
  assert.deepEqual(plain.map((r) => r.url), ['https://a.example/leopoldstadt']);
  const ask = async () => { const hiddenRows = []; const rows = await ud.serpQuery('"Leopoldstadt" hidden rows', { resolveOpaque: true, hiddenRows, log: () => {} }); return [rows, hiddenRows]; };
  const asked = sdQueries.length;
  assert.deepEqual(await ask(), [plain, [row]], 'an answer cached without hidden rows is not reused, and results are unchanged');
  assert.deepEqual(await ask(), [plain, [row]]);
  assert.equal(sdQueries.length, asked + 1, 'the second answer came from the cache');
});

test('BRO-8829: a re-asked search reports only the kept answer\'s hidden rows', async () => {
  sdOrganic = [
    { title: 'Off site', displayed_link: 'https://b.example › x', snippet: 'x', link: 'https://b.example/x' },
    { title: 'Hidden', displayed_link: 'https://b.example › y', snippet: 'y', link: tok(3) },
  ];
  const hiddenRows = [];
  await ud.serpQuery('site:newyorker.com "Leopoldstadt" hidden re-ask', { hiddenRows, log: () => {} });
  assert.equal(sdQueries.length, 2, 'the ignored site: filter was re-asked once');
  assert.equal(hiddenRows.length, 1);
});
