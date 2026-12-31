// BRO-8945: cititour was SERP-only, so opening-window runs skipped it and 3 shows were found late.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
// Shows come from the pools below; the live shows.json is never read (BRO-8107).
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const poller = require('../outlet-listing-poller.js');
const ow = require('./outlet-opening-window.js');

test('cititour has a window-pollable strategy (not SERP-only)', () => {
  assert.ok(ow.windowStrategyFor('cititour', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG));
  assert.ok(!poller.SKIP_OUTLETS.has('cititour'));
});

test('urlFilter keeps the real missed reviews and drops section pages', () => {
  const f = poller.CITITOUR_URL_FILTER;
  for (const u of [
    'https://cititour.com/NYC_News/Donna-Vivino-Kills-It-in-Kilgallen/11258',
    'https://cititour.com/NYC_News/Tom-Hiddleston-and-Hayley-Atwell-Make-the-Most-of-Much-Ado-About-Nothing/11227',
  ]) assert.ok(f.test(u), u);
  assert.ok(!f.test('https://cititour.com/NYC_News/'));
  assert.ok(!f.test('https://cititour.com/'));
});

test('Kilgallen opening is polled with cititour in window mode', () => {
  const shows = [{ id: 'kilgallen-off-broadway-2026', category: 'off-broadway', openingDate: '2026-12-04' }];
  const now = Date.parse('2026-12-04T15:00:00Z');
  const win = ow.selectWindowShows(shows, now);
  assert.equal(win.length, 1);
  assert.ok(ow.windowStrategyFor('cititour', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG));
});

test('image-only story anchors yield their alt text as headline (cititour home page shape)', () => {
  const helpers = require('./outlet-listing-helpers.js');
  const html = '<a href="https://cititour.com/NYC_News/Donna-Vivino-Kills-It-in-Kilgallen/11258"><img src="https://cititour.com/NYC_News/photos/x.jpg" alt="Donna Vivino Kills It in Kilgallen"></a>'
    + '<a href="https://cititour.com/NYC_News/The-Stars-Cant-Save-Galileo/11265"><img src="x.jpg" alt="The Stars Can’t Save Galileo"></a>';
  const items = helpers.extractListingUrls(html, 'cititour.com', { altHeadline: true });
  assert.deepEqual(items.map((i) => i.headline), ['Donna Vivino Kills It in Kilgallen', 'The Stars Can’t Save Galileo']);
});

test('alt fallback is opt-in and a text anchor wins in either order; cititour page-confirms every match', () => {
  const helpers = require('./outlet-listing-helpers.js');
  const img = '<a href="https://cititour.com/NYC_News/A-Story-Here/1"><img alt="Alt Headline Text"></a>';
  const txt = '<a href="https://cititour.com/NYC_News/A-Story-Here/1">Text Headline Wins</a>';
  assert.equal(helpers.extractListingUrls(img, 'cititour.com').length, 0);
  for (const html of [img + txt, txt + img]) {
    const items = helpers.extractListingUrls(html, 'cititour.com', { altHeadline: true });
    assert.deepEqual(items.map((i) => i.headline), ['Text Headline Wins']);
  }
  const c = poller.OUTLET_STRATEGY_CONFIG.cititour;
  assert.equal(c.pageConfirmAll, true);
  assert.equal(c.altHeadline, true);
});

// BRO-8945 follow-up: the home page is a curated subset and Spring Awakening (2026-12-14) was still missed with it.
// Shapes below are cititour.com/NYC_News/ as served 2026-12-22 (preview text shortened).
const NEWS_PAGE = `
<p><a href="https://cititour.com/NYC_News/Spring-Awakening-Is-the-Perfect-Antidote-to-Winter/11281">Details</a></p>
<p><a href="https://cititour.com/NYC_Broadway/Spring-Awakening/1421"><strong>SEE DETAILS/TICKETS</strong></a></p>
<div class="story-card"><a href="https://cititour.com/NYC_News/Spring-Awakening-Is-the-Perfect-Antidote-to-Winter/11281">
  <span class="story-content"><span class="story-title">Spring Awakening Is the Perfect Antidote to Winter</span>
  <span class="story-preview">By Brian Scott Lipton. Recent productions of The Outsiders and John Proctor ...</span></span></a></div>
<div class="story-card"><a href="https://cititour.com/NYC_News/Donna-Vivino-Kills-It-in-Kilgallen/11258">
  <span class="story-content"><span class="story-title">Donna Vivino Kills It in Kilgallen</span>
  <span class="story-preview">By Brian Scott Lipton ...</span></span></a></div>`;

test('cititour reads the full news list, not the curated home page', () => {
  assert.equal(new URL(poller.OUTLET_STRATEGY_CONFIG.cititour.url).pathname, '/NYC_News/');
});

test('news list: story-title is the headline; "Details" links and previews never are; missed shows match', () => {
  const helpers = require('./outlet-listing-helpers.js');
  const c = poller.OUTLET_STRATEGY_CONFIG.cititour;
  const items = helpers.extractListingUrls(NEWS_PAGE, 'cititour.com', { altHeadline: c.altHeadline }).filter((i) => c.urlFilter.test(i.url));
  assert.deepEqual(items.map((i) => i.headline), ['Spring Awakening Is the Perfect Antidote to Winter', 'Donna Vivino Kills It in Kilgallen']);
  const shows = [
    { id: 'spring-awakening-off-broadway-2026', title: 'Spring Awakening', status: 'open', category: 'off-broadway', openingDate: '2026-12-13' },
    { id: 'kilgallen-off-broadway-2026', title: 'Kilgallen', status: 'open', category: 'off-broadway', openingDate: '2026-12-03' },
    { id: 'much-ado-about-nothing-2026', title: 'Much Ado About Nothing', status: 'open', category: 'broadway', openingDate: '2026-11-19' },
  ];
  const ids = (headline) => helpers.findMatchingShows(headline, '', shows, '', { rivalIndex: null }).map((s) => s.id);
  assert.deepEqual(ids(items[0].headline), ['spring-awakening-off-broadway-2026']);
  assert.deepEqual(ids(items[1].headline), ['kilgallen-off-broadway-2026']);
  assert.deepEqual(ids('Tom Hiddleston and Hayley Atwell Make the Most of Much Ado About Nothing'), ['much-ado-about-nothing-2026']);
});

test('a badge over a thumbnail gives way to the image alt', () => {
  const helpers = require('./outlet-listing-helpers.js');
  const html = '<a href="https://cititour.com/NYC_Broadway/Much-Ado-About-Nothing/1414"><span class="image-badge">HOT TICKET</span><img src="x.jpg" alt="MUCH ADO ABOUT NOTHING"></a>';
  assert.deepEqual(helpers.extractListingUrls(html, 'cititour.com', { altHeadline: true }).map((i) => i.headline), ['MUCH ADO ABOUT NOTHING']);
});

test('page confirm: Theater/Theatre spelling does not refuse a venue-only show, and another house still does', () => {
  const { pageConfirmsShow } = require('./outlet-listing-helpers.js');
  const show = { id: 'kilgallen-off-broadway-2026', title: 'Kilgallen', venue: "Theater at St. Jean's", cast: [], creativeTeam: [] };
  assert.equal(pageConfirmsShow("Donna Vivino Kills It in Kilgallen. Kilgallen, being presented by the York Theatre Company at the Theatre at St. Jean's, succeeds.", show), true);
  assert.equal(pageConfirmsShow('Kilgallen, now at the Lucille Lortel Theatre, succeeds.', show), false);
});

// BRO-8945, 2026-12-31: replaying every past case showed Waiting for Lefty (2026-11-03) still matched nothing, and
// Wanted (2026-11-09, filed by the opening-night lane) too: one is stored as "Clifford Odets’ Waiting for Lefty", the
// other is a common word. Cititour's reviews open with the critic's byline and its news posts do not, so a bylined post
// with no show in its headline is read and must confirm exactly one show that just opened.
const { decideFiling } = require('./outlet-item-filing.js');
const helpersLib = require('./outlet-listing-helpers.js');
const CITITOUR = poller.OUTLET_STRATEGY_CONFIG.cititour;
const PERSON = (name, role = 'Actor') => ({ name, role });
const LEFTY = { id: 'clifford-odets-waiting-for-lefty-off-broadway-2026', title: 'Clifford Odets’ Waiting for Lefty', venue: 'Classic Stage Company', status: 'open', category: 'off-broadway', market: 'broadway', previewsStartDate: '2026-10-15', openingDate: '2026-11-02', closingDate: '2026-12-06', cast: [], creativeTeam: [PERSON('Clifford Odets', 'Playwright')] };
const WANTED = { id: 'wanted-2022', title: 'Wanted', venue: 'James Earl Jones Theatre', status: 'open', category: 'broadway', market: 'broadway', previewsStartDate: '2026-10-15', openingDate: '2026-11-08', cast: [PERSON('Solea Pfeiffer'), PERSON('Ledisi')], creativeTeam: [] };
const KOWALSKI = { id: 'kowalski-off-broadway-2025', title: 'Kowalski', venue: 'The Duke on 42nd Street', status: 'open', category: 'off-broadway', market: 'broadway', previewsStartDate: '2025-01-13', openingDate: '2025-01-25', cast: [PERSON('Robin Lord Taylor')], creativeTeam: [] };
const SPRING = { id: 'spring-awakening-off-broadway-2026', title: 'Spring Awakening', venue: 'Studio Seaview', status: 'open', category: 'off-broadway', market: 'broadway', previewsStartDate: '2026-11-27', openingDate: '2026-12-13', cast: [], creativeTeam: [PERSON('Danya Taymor', 'Director')] };
const BRIDGE = { id: 'a-view-from-the-bridge-off-broadway-2026', title: 'A View from the Bridge', venue: 'Ellen Stewart Theatre', status: 'open', category: 'off-broadway', market: 'broadway', previewsStartDate: '2026-11-25', openingDate: '2026-12-13', cast: [PERSON('Sam Rockwell')], creativeTeam: [PERSON('Arthur Miller', 'Playwright')] };
const BRIDGE_CHICAGO = { ...BRIDGE, id: 'a-view-from-the-bridge-regional-2026', venue: 'Chopin Theatre, Chicago, IL', category: 'regional', market: 'regional', openingDate: '2026-12-06', previewsStartDate: null, cast: [] };

const LEAD = 'By Brian Scott Lipton ';
/** One news-list card as cititour serves it, read by the real extractor. */
const card = (path, title, teaser) => helpersLib.extractListingUrls(
  `<div class="story-card"><a href="https://cititour.com/NYC_News/${path}"><span class="story-content"><span class="story-title">${title}</span>\n<span class="story-preview">${teaser}</span></span></a></div>`,
  'cititour.com', { altHeadline: CITITOUR.altHeadline })[0];
async function file(item, { pool, live = pool, now, date, body, filed = [], win = false, cache = {}, fetcher = null }) {
  const stats = { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 };
  const html = `<html><head><meta property="article:published_time" content="${date}T21:04:00-05:00"></head><body>${body}</body></html>`;
  const at = Date.parse(now);
  const r = await decideFiling(item, {
    outletId: 'cititour', outletCfg: CITITOUR, feedPool: pool, activeShows: pool, liveShows: live, allShows: live, win, now: at, log: () => {},
    isFiled: (id) => filed.includes(id), skipCandidate: (id) => filed.includes(id), ...poller.bylinedHold(cache, item.url),
    confirm: (u, c, o) => poller.confirmOnPage(u, c, stats, { ...o, unconfirmedCache: cache, fetcher: fetcher || (async () => html) }),
  });
  return { ids: r.matchedShows.map((s) => s.id), stats };
}
const NOV = [LEFTY, WANTED];
const LEFTY_ITEM = () => card('Its-the-Right-Time-for-Waiting-for-Lefty/11172', "It's the Right Time for Waiting for Lefty", `${LEAD}As a general rule, agitprop theater...`);
const LEFTY_PAGE = `${LEAD}... Clifford Odets' 1935 one-act drama, "Waiting for Lefty," now at Classic Stage Company ... a new production of "Waiting for Lefty."`;

test('Waiting for Lefty and Spring Awakening file on the first read', async () => {
  const lefty = await file(LEFTY_ITEM(), { pool: NOV, now: '2026-11-03T05:00:00Z', date: '2026-11-02', body: LEFTY_PAGE });
  assert.deepEqual(lefty.ids, [LEFTY.id]);
  const spring = await file(card('Spring-Awakening-Is-the-Perfect-Antidote-to-Winter/11281', 'Spring Awakening Is the Perfect Antidote to Winter', `${LEAD}Does any...`),
    { pool: [SPRING, BRIDGE], now: '2026-12-14T05:00:00Z', date: '2026-12-13', body: `${LEAD}Danya Taymor ... "Spring Awakening"` });
  assert.deepEqual(spring.ids, [SPRING.id]);
});

test('a common-word title and a typo in the headline are found through the byline', async () => {
  const wanted = await file(card('A-Great-Cast-Will-Make-You-Want-to-See-Wanted/11184', 'A Great Cast Will Make You Want to See Wanted', `${LEAD}Two sisters...`),
    { pool: NOV, now: '2026-11-09T05:00:00Z', date: '2026-11-08', body: `${LEAD}Solea Pfeiffer and Ledisi lead "Wanted" ... Go see "Wanted."` });
  assert.deepEqual(wanted.ids, [WANTED.id]);
  const kowalski = await file(card('Kowalksi-Brings-Drama-and-Desire-to-Off-Broadway/9196', 'Kowalksi Brings Drama and Desire to Off-Broadway', `${LEAD}In 1947...`),
    { pool: [KOWALSKI], now: '2025-01-26T05:00:00Z', date: '2025-01-25', body: `${LEAD}Robin Lord Taylor plays Tennessee Williams in "Kowalski" ... "Kowalski" runs 85 minutes` });
  assert.deepEqual(kowalski.ids, [KOWALSKI.id]);
});

test('a news post (no byline) with no show in its headline is never read', async () => {
  const r = await file(card('Around-Town/11174', 'Around Town: Ice Skating and a Birthday Bash', 'Looking for things to do? ...'), { pool: NOV, now: '2026-11-03T05:00:00Z', date: '2026-11-02', body: LEFTY_PAGE });
  assert.deepEqual(r.ids, []);
  assert.equal(r.stats.fetched, 0);
});

test('a bylined review is not tried against new shows when it names, or is filed to, another running show', async () => {
  const body = `${LEAD}Danya Taymor ... "Spring Awakening" ... recalls Odets' "Waiting for Lefty" by Clifford Odets`;
  const live = [{ ...SPRING, previewsStartDate: '2026-10-20' }, LEFTY, WANTED]; // Spring Awakening already in previews
  const now = '2026-11-04T05:00:00Z';
  const named = await file(card('Spring-Awakening-Again/1', 'Spring Awakening Again', `${LEAD}...`), { pool: [LEFTY], live, now, date: '2026-11-03', body, win: true });
  assert.deepEqual(named, { ids: [], stats: { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 } });
  const filed = await file(card('See-Wanted/2', 'A Great Cast Will Make You Want to See It', `${LEAD}...`), { pool: [LEFTY], live, now, date: '2026-11-03', body, filed: [WANTED.id], win: true });
  assert.deepEqual([filed.ids, filed.stats.fetched], [[], 0]);
});

test('a page that confirms two new shows files neither; an old show is no candidate', async () => {
  const both = `${LEAD}Clifford Odets' "Waiting for Lefty" and Solea Pfeiffer in "Wanted" ... "Lefty" ... See "Waiting for Lefty" first, "Wanted" second`;
  const two = await file(card('Two-Openings/3', 'Two Openings Worth Your Time', `${LEAD}...`), { pool: NOV, now: '2026-11-09T05:00:00Z', date: '2026-11-08', body: both });
  assert.deepEqual(two.ids, []);
  // A new show the review only mentions once is not its show.
  const passing = await file(card('A-Star-Turn/4', 'A Star Turn', `${LEAD}...`), { pool: [LEFTY], now: '2026-11-09T05:00:00Z', date: '2026-11-08', body: `${LEAD}${'An old hit sings on. '.repeat(80)} ... unlike Clifford Odets' "Waiting for Lefty"` });
  assert.deepEqual(passing.ids, []);
  // Held: the next run does not fetch it again. Later, with Lefty out of the window pool or closed, it still files neither.
  const cache = {};
  const again = { pool: NOV, now: '2026-11-09T05:00:00Z', date: '2026-11-08', body: both, cache };
  const item = () => card('Two-Openings/3', 'Two Openings Worth Your Time', `${LEAD}...`);
  await file(item(), again);
  assert.deepEqual(Object.keys(cache).map((k) => k.split('|')[1]), ['*bylined*']); // one entry, none per show
  assert.equal((await file(item(), again)).stats.fetched, 0);
  const later = await file(item(), { pool: [WANTED], live: NOV, now: '2026-11-18T05:00:00Z', date: '2026-11-08', body: both, win: true });
  assert.deepEqual(later.ids, []);
  const closedLefty = { ...LEFTY, status: 'closed', closingDate: '2026-11-15' };
  const afterClose = await file(item(), { pool: [WANTED], live: [WANTED, closedLefty], now: '2026-11-20T05:00:00Z', date: '2026-11-08', body: both });
  assert.deepEqual(afterClose.ids, []);
  const old = await file(LEFTY_ITEM(), { pool: [LEFTY], now: '2027-01-10T05:00:00Z', date: '2026-11-02', body: LEFTY_PAGE });
  assert.deepEqual([old.ids, old.stats.fetched], [[], 0]);
  // A short run that closed before the next read still gets its own review.
  const shortRun = await file(LEFTY_ITEM(), { pool: [WANTED], live: [WANTED, closedLefty], now: '2026-11-20T05:00:00Z', date: '2026-11-02', body: LEFTY_PAGE });
  assert.deepEqual(shortRun.ids, [LEFTY.id]);
  // Already filed to a show that has closed since: not read again for a new one.
  const refiled = await file(item(), { pool: [WANTED], live: [WANTED, closedLefty], now: '2026-11-20T05:00:00Z', date: '2026-11-08', body: both, filed: [LEFTY.id] });
  assert.equal(refiled.stats.fetched, 0);
});

test('cititour reviews New York only: the same title in Chicago is never filed with it', async () => {
  const r = await file(card('Sam-Rockwell-and-Carla-Gugino-Offer-a-View-From-the-Bridge/11280', 'Sam Rockwell and Carla Gugino Offer a View From the Bridge', `${LEAD}It says...`),
    { pool: [BRIDGE, BRIDGE_CHICAGO], now: '2026-12-14T05:00:00Z', date: '2026-12-13', body: `${LEAD}Arthur Miller ... Sam Rockwell ... "A View From the Bridge"` });
  assert.deepEqual(r.ids, [BRIDGE.id]);
});

test('a bylined review whose headline names the new show files with no credit on file; a news post does not', async () => {
  const tartuffe = { id: 'tartuffe-off-broadway-2025', title: 'Tartuffe', venue: 'New York Theatre Workshop', status: 'open', category: 'off-broadway', market: 'broadway', previewsStartDate: '2025-11-28', openingDate: '2025-12-16', cast: [], creativeTeam: [] };
  const at = { pool: [tartuffe], now: '2025-12-17T05:00:00Z', date: '2025-12-16' };
  // The house is printed "NYTW" and sits far below the site header, so neither credit, venue nor page head proves it.
  const body = `${'Cititour Search '.repeat(40)}${LEAD}NYTW's new production of "Tartuffe" ...`;
  const review = await file(card('NYTWs-Tartuffe-Needs-More-Bite/10233', "NYTW's Tartuffe Needs More Bite", `${LEAD}The online blurb...`), { ...at, body });
  assert.deepEqual(review.ids, [tartuffe.id]);
  const news = await file(card('Tartuffe-Extends-Run/10240', 'Tartuffe Extends Run', 'The production will now play...'), { ...at, body: body.replace(LEAD, '') });
  assert.deepEqual(news.ids, []);
});

/** The cache as a run `days` later loads it, through the poller's own save and load. */
const dayLater = (cache, days) => {
  const dir = mkdtempSync(join(tmpdir(), 'cititour-cache-'));
  try {
    const f = join(dir, 'c.json');
    poller.saveUnconfirmedCache(cache, f);
    return poller.loadUnconfirmedCache(f, Date.now() + days * 86400000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('Wanted needs its title printed as a title: the ordinary word, or a sentence that opens with it, is not the show', async () => {
  const review = (text) => file(card('A-Luminous-Night-Downtown/11400', 'A Luminous Night Downtown', `${LEAD}Two strangers...`),
    { pool: NOV, now: '2026-11-12T05:00:00Z', date: '2026-11-11', body: `${LEAD}${text}` });
  for (const text of [
    'In "Dear Stranger," Solea Pfeiffer plays a woman who always wanted more. She wanted it badly.',
    'In "Dear Stranger," Solea Pfeiffer dazzles. Wanted posters line the set. Wanted or not, she stays.',
    '"Wanted to be free," sings Solea Pfeiffer in "Dear Stranger." "Wanted to be seen," she adds.',
    `In "Dear Stranger," a woman who wanted more finds it. ${'The songs land well. '.repeat(50)} Solea Pfeiffer, last seen in "Wanted," is superb.`,
  ]) assert.deepEqual((await review(text)).ids, [], text);
  for (const text of [
    'Solea Pfeiffer leads the new musical "Wanted," at the James Earl Jones Theatre.',
    'Solea Pfeiffer leads the new musical Wanted at the James Earl Jones Theatre.',
    'Solea Pfeiffer leads the new musical \u201cWanted\u201d with grit.',
  ]) assert.deepEqual((await review(text)).ids, [WANTED.id], text);
});

test('a bylined page read and refused is held a week, in one cache entry; an unreadable page is retried the next day', async () => {
  const at = { pool: NOV, now: '2026-11-12T05:00:00Z', date: '2026-11-11' };
  const item = () => card('A-Night-at-the-Cabaret/11401', 'A Night at the Cabaret', `${LEAD}...`);
  for (const body of [`${LEAD}A cabaret singer charms.`, `${LEAD}A cabaret singer who once wanted fame charms.`]) { // names no new show; names one but not as its subject
    const cache = {};
    assert.equal((await file(item(), { ...at, body, cache })).stats.fetched, 1);
    assert.deepEqual(Object.keys(cache).map((k) => k.split('|')[1]), ['*bylined*']);
    assert.equal((await file(item(), { ...at, body, cache: dayLater(cache, 6) })).stats.fetched, 0);
    assert.equal((await file(item(), { ...at, body, cache: dayLater(cache, 8) })).stats.fetched, 1);
  }
  const cache = {};
  const dead = async () => { throw new Error('HTTP 403'); };
  await file(item(), { ...at, body: '', cache, fetcher: dead });
  assert.equal((await file(item(), { ...at, body: '', cache })).stats.fetched, 0);
  assert.equal((await file(item(), { ...at, body: '', cache: dayLater(cache, 2) })).stats.fetched, 1);
  // A wall that happens to print a common-word title was not read either: retried the next day, not held a week.
  const wall = {};
  await file(item(), { ...at, body: 'The page you wanted could not be found', cache: wall });
  assert.deepEqual(Object.keys(wall).map((k) => k.split('|')[1]), ['*unreadable*']);
  // Out of paid budget is not a read: nothing is held, the next run tries again.
  const unread = {};
  await file(item(), { ...at, body: '', cache: unread, fetcher: async () => { throw Object.assign(new Error('cap'), { code: 'PAID_BUDGET' }); } });
  assert.deepEqual(unread, {});
});
