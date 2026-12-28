import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isShowScoreStatusEligible } = require('./showscore-status-eligibility.js');
const { checkTourData, checkShowPage, expectedCities, isScoredSlim } = require('./tour-page-audit.js');
import { readFileSync } from 'node:fs';

// BRO-4876: ShowScore "Closed" on a tour's borrowed URL closed the live
// Operation Mincemeat tour with no closingDate; the audit then saw 24 future stops.
const urls = { 'operation-mincemeat-tour-2026': 'x', 'a-show': 'y' };

test('ShowScore refresh never touches tours', () => {
  assert.equal(isShowScoreStatusEligible({ id: 'operation-mincemeat-tour-2026', category: 'tour', status: 'open' }, urls), false);
});
test('ShowScore refresh still covers open non-tour shows with a URL', () => {
  assert.equal(isShowScoreStatusEligible({ id: 'a-show', category: 'broadway', status: 'open' }, urls), true);
  assert.equal(isShowScoreStatusEligible({ id: 'a-show', category: 'off-broadway', status: 'previews' }, urls), true);
  assert.equal(isShowScoreStatusEligible({ id: 'a-show', category: 'broadway', status: 'closed' }, urls), false);
  assert.equal(isShowScoreStatusEligible({ id: 'nope', category: 'broadway', status: 'open' }, urls), false);
});
test('audit flags a closed tour that still has future stops', () => {
  const show = { id: 't', title: 'T', category: 'tour', status: 'closed', closingDate: null, openingDate: '2026-09-20', images: { poster: '/images/shows/t/poster.webp' }, synopsis: 'x'.repeat(50) };
  const schedule = { stops: [{ city: 'Boston, MA', venue: 'V', start: '2026-12-01', end: '2026-12-06' }] };
  const out = checkTourData({ show, parent: null, schedule, today: '2026-10-08' });
  assert.ok(out.some(f => f.code === 'closed-tour-has-future-stops'));
});

test('Show Score URL discovery skips tours (they only find the parent page)', () => {
  const { canDiscoverShowScoreUrl } = require('./showscore-status-eligibility.js');
  assert.equal(canDiscoverShowScoreUrl({ category: 'tour' }), false);
  assert.equal(canDiscoverShowScoreUrl({ category: 'broadway' }), true);
});

// BRO-4978: the schedule fetcher must keep exactly what the audit accepts.
test('fetcher drops stops ending before openingDate but keeps an opening engagement that starts early', () => {
  const { rowsFromLaunch } = require('../fetch-tour-schedules.js');
  const d = s => new Date(`${s}T00:00:00Z`);
  const row = (city, start, end) => ({ city, venue: 'V', start: d(start), end: d(end) });
  const show = { id: 'dd', title: 'Dirty Dancing', category: 'tour', status: 'open', closingDate: null, openingDate: '2026-08-12', images: { poster: '/images/shows/dd/poster.webp' }, synopsis: 'x'.repeat(50) };
  const rows = [row('Utica, NY', '2026-08-07', '2026-08-07'), row('Wichita, KS', '2026-08-10', '2026-08-23'), row('St. Paul, MN', '2026-08-25', '2026-09-06')];
  const kept = rowsFromLaunch(rows, show);
  assert.deepEqual(kept.map(r => r.city), ['Wichita, KS', 'St. Paul, MN']);
  const iso = x => x.toISOString().slice(0, 10);
  const stops = kept.map(r => ({ city: r.city, venue: r.venue, start: iso(r.start), end: iso(r.end) }));
  assert.ok(!checkTourData({ show, parent: null, schedule: { stops }, today: '2026-10-11' }).some(f => f.code === 'stops-before-opening'));
  const all = rows.map(r => ({ city: r.city, venue: r.venue, start: iso(r.start), end: iso(r.end) }));
  assert.ok(checkTourData({ show, parent: null, schedule: { stops: all }, today: '2026-10-11' }).some(f => f.code === 'stops-before-opening'));
});

// BRO-4979: city pages count scored tours only, but the tours list also carries
// unscored running tours, so the audit expected 31 pages the site never builds.
test('expectedCities counts only the scored ids it is given', () => {
  const stop = { city: 'Ames, IA', start: '2026-11-01', end: '2026-11-02' };
  const tours = ['a', 'b', 'c', 'd'].map(id => ({ id, status: 'open' }));
  const schedules = Object.fromEntries(tours.map(t => [t.id, { stops: [stop] }]));
  const cities = ids => expectedCities({ tours, schedules, listedIds: new Set(ids), today: '2026-10-12' });
  assert.ok(cities(['a', 'b', 'c']).has('ames-ia'));
  assert.ok(!cities(['a', 'b']).has('ames-ia'), 'two scored + two unscored tours must not make a page');
});

test('audit script feeds expectedCities scored ids, not every tours-list id', () => {
  const src = readFileSync(new URL('../audit-tour-pages.js', import.meta.url), 'utf8');
  assert.ok(!/expectedCities\([^)]*listedIds: new Set\(listed\.keys\(\)\)/.test(src));
  assert.ok(/listedIds: scoredIds/.test(src));
});

test('isScoredSlim: cs present means scored; missing json or cs does not', () => {
  assert.equal(isScoredSlim({ cs: 84.59 }), true);
  assert.equal(isScoredSlim({ id: 'x', cov: {} }), false);
  assert.equal(isScoredSlim(null), false);
});

// BRO-4981: an unscored tour card has no "N reviews" line; the list parser
// used to climb into the grid and borrow the neighbouring card's count.
test('parseListPage: unscored tour card does not borrow a neighbour review count', () => {
  const { parseListPage } = require('./tour-page-audit.js');
  const card = (id, rc) => `<div><a href="/show/${id}"><div>${id}</div>${rc ? `<span>${rc}</span>` : ''}</a></div>`;
  const html = `<html><body><div>${card('a-tour-2026', '3 reviews')}${card('b-tour-2026', null)}${card('c-tour-2026', '5 reviews')}</div></body></html>`;
  const byId = Object.fromEntries(parseListPage(html).shows.map(s => [s.id, s.reviewCount]));
  assert.deepEqual(byId, { 'a-tour-2026': 3, 'b-tour-2026': null, 'c-tour-2026': 5 });
});

// BRO-4980: 273 schedule-city-unlinked errors came from expectedCities counting
// unscored tours (BRO-4979). With the scored-only set, a city the site never
// builds must not be demanded as a link, and a real city page still must be.
test('schedule-city-unlinked follows the scored-only city set', () => {
  const stop = { city: 'Ames, IA', venue: 'V', start: '2026-11-01', end: '2026-11-02' };
  const tours = ['a', 'b', 'c', 'd'].map(id => ({ id, status: 'open' }));
  const schedules = Object.fromEntries(tours.map(t => [t.id, { stops: [stop] }]));
  const cityPages = ids => new Set(expectedCities({ tours, schedules, listedIds: new Set(ids), today: '2026-10-12' }).keys());
  const page = cityHref => ({
    tourSubtitle: 'National Tour', now: null, next: null, hasSchedule: true, scheduleCount: 1,
    scheduleAll: [{ city: stop.city, venue: stop.venue, range: '', cityHref }], scheduleShown: [], ticketHrefs: [], jsonLd: [], rows: [], h: [],
  });
  const run = (cp, href) => checkShowPage({ url: '/show/a', page: page(href), show: { id: 'a', status: 'open' }, schedule: { stops: [stop] }, todays: ['2026-10-12'], cityPages: cp })
    .filter(f => /^schedule-city-/.test(f.code)).map(f => f.code);
  assert.deepEqual(run(cityPages(['a', 'b']), null), [], 'unscored mix builds no Ames page, so no link is expected');
  assert.deepEqual(run(cityPages(['a', 'b', 'c']), null), ['schedule-city-unlinked']);
  assert.deepEqual(run(cityPages(['a', 'b', 'c']), '/tours/ames-ia'), []);
});

// BRO-5261 retro-review of BRO-4980: the live build may be a day old, so a
// city page that appears or drops at midnight must not raise unlinked or
// dead-link errors (the sitemap check already allowed yesterday's set).
test('schedule-city checks tolerate a one-day build lag', () => {
  const stop = { city: 'Ames, IA', venue: 'V', start: '2026-11-01', end: '2026-11-02' };
  const page = cityHref => ({
    tourSubtitle: 'National Tour', now: null, next: null, hasSchedule: true, scheduleCount: 1,
    scheduleAll: [{ city: stop.city, venue: stop.venue, range: '', cityHref }], scheduleShown: [], ticketHrefs: [], jsonLd: [], rows: [], h: [],
  });
  const run = (cp, prev, href) => checkShowPage({ url: '/show/a', page: page(href), show: { id: 'a', status: 'open' }, schedule: { stops: [stop] }, todays: ['2026-10-12', '2026-10-13'], cityPages: cp, cityPagesPrev: prev })
    .filter(f => /^schedule-city-/.test(f.code)).map(f => f.code);
  const on = new Set(['ames-ia']); const off = new Set();
  assert.deepEqual(run(on, off, null), [], 'page appears today, build from yesterday has no link yet');
  assert.deepEqual(run(off, on, '/tours/ames-ia'), [], 'page dropped today, build from yesterday still links it');
  assert.deepEqual(run(on, on, null), ['schedule-city-unlinked']);
  assert.deepEqual(run(off, off, '/tours/ames-ia'), ['schedule-city-dead-link']);
  assert.deepEqual(run(on, null, null), ['schedule-city-unlinked'], 'no prev set keeps the old single-day rule');
});

test('poster-missing: a searched tour with no art it could borrow warns, anything else errors (BRO-5491, BRO-7118)', async () => {
  const { checkTourData } = (await import('node:module')).createRequire(import.meta.url)('./tour-page-audit.js');
  const show = { id: 'x-tour-2026', title: 'X', category: 'tour', images: { hero: null, thumbnail: null, poster: null } };
  const f = o => checkTourData({ show, today: '2026-10-18', ...o }).filter(x => /^poster-/.test(x.code || x.check || ''));
  const level = o => { const r = f(o); return r.length ? [r[0].level || r[0].severity, r[0].code || r[0].check] : null; };
  assert.deepEqual(level({}), ['error', 'poster-missing']);
  assert.deepEqual(level({ artSearchedNone: true }), ['warn', 'poster-unfindable']);
  const parent = { id: 'x-2020', title: 'X', category: 'broadway', images: { poster: '/images/shows/x-2020/poster.webp' } };
  assert.deepEqual(level({ artSearchedNone: true, parent }), ['error', 'poster-missing'], 'the parent has art the tour should be wearing');
  assert.deepEqual(level({ artSearchedNone: true, parent: { ...parent, images: {} } }), ['warn', 'poster-unfindable'], 'the parent has none either');
  assert.deepEqual(level({ artSearchedNone: true, parent, show: { ...show, noParentArtFallback: true } }), ['warn', 'poster-unfindable'], 'barred from the parent art');
  assert.deepEqual(level({ parent: { ...parent, images: {} } }), ['error', 'poster-missing'], 'not searched yet');
});

// BRO-6728: city hubs (BRO-6517) list the metro's own productions under the
// tour stops. 62 city-row-unknown-show errors were those rows, not bad data.
const hubHtml = rows => `<html><head><meta name="robots" content="index"></head><body><h1>Chicago Theater</h1>${
  Object.entries(rows).map(([sec, lis]) => `<section aria-labelledby="tc-${sec}"><ul>${lis.map(([when, href]) => `<li><p>${when} · V</p><a href="/show/${href}">x</a></li>`).join('')}</ul></section>`).join('')
}</body></html>`;
const hubCase = (rows, { hub = { name: 'Chicago, IL' }, localShows } = {}) => {
  const { checkCityPage, parseCityPage } = require('./tour-page-audit.js');
  const tours = [{ id: 't-tour-2026', title: 'T', status: 'open' }];
  const schedules = { 't-tour-2026': { stops: [{ city: 'Chicago, IL', venue: 'V', start: '2026-10-01', end: '2026-11-30' }] } };
  const expected = { slug: 'chicago-il', city: 'Chicago, IL', stops: schedules['t-tour-2026'].stops.map(s => ({ ...s, showId: 't-tour-2026' })), indexed: true, hub };
  return checkCityPage({ url: '/tours/chicago-il', page: parseCityPage(hubHtml(rows)), expected, tours, schedules, tickets: {}, todays: ['2026-11-02', '2026-11-03'], inSitemap: true, localShows })
    .filter(f => /^city-row-/.test(f.code)).map(f => `${f.code} ${f.message.split(/[,"]/)[0].trim()}`);
};
const locals = [
  { id: 'mud-row-regional-2026', slug: 'mud-row', category: 'regional', city: 'chicago-il', status: 'open', openingDate: '2026-10-01' },
  { id: 'old-regional-2025', category: 'regional', city: 'chicago-il', status: 'closed', openingDate: '2025-01-01', closingDate: '2025-02-01' },
  { id: 'soon-regional-2027', category: 'regional', city: 'chicago-il', status: 'upcoming', openingDate: '2027-01-01' },
  { id: 'dc-play-regional-2026', category: 'regional', city: 'washington-dc', status: 'open' },
];

test('hub rows for the city\'s own productions pass; other rows still error (BRO-6728)', () => {
  const rows = { now: [['Oct 1–Nov 30', 't-tour-2026'], ['Oct 1, 2026', 'mud-row'], ['x', 'dc-play-regional-2026'], ['x', 'ghost-2026']], ahead: [['x', 'soon-regional-2027']], past: [['x', 'old-regional-2025']] };
  assert.deepEqual(hubCase(rows, { localShows: locals }), [
    'city-row-wrong-city row links /show/dc-play-regional-2026',
    'city-row-unknown-show row links /show/ghost-2026',
  ]);
  assert.equal(hubCase(rows).filter(c => c.startsWith('city-row-unknown-show')).length, 5, 'without localShows every local row is unknown');
});

test('hub local rows are checked for their section and the hub start date (BRO-6728)', () => {
  const rows = { now: [['x', 'old-regional-2025']], past: [['x', 'mud-row'], ['x', 'soon-regional-2027']] };
  assert.deepEqual(hubCase(rows, { localShows: locals }), [
    'city-row-section old-regional-2025 is under',
    'city-row-section mud-row-regional-2026 is under',
    'city-row-section soon-regional-2027 is under',
  ]);
  assert.deepEqual(hubCase({ past: [['x', 'old-regional-2025']] }, { localShows: locals, hub: { name: 'Chicago, IL', since: '2026-05-01' } }),
    ['city-row-local-hidden old-regional-2025 closed before the hub\'s 2026-05-01 start but is listed']);
});

test('local rows on a non-hub city page are an error (BRO-6728)', () => {
  assert.deepEqual(hubCase({ now: [['x', 'mud-row']] }, { localShows: locals, hub: null }),
    ['city-row-local-not-hub row links /show/mud-row']);
});

test('withHubs adds every launched hub as an indexed page, whatever its tour count (BRO-6728)', () => {
  const { withHubs } = require('./tour-page-audit.js');
  const expected = new Map([['ames-ia', { slug: 'ames-ia', city: 'Ames, IA', stops: [1], indexed: false }], ['chicago-il', { slug: 'chicago-il', city: 'Chicago, IL', stops: [2], indexed: false }]]);
  const out = withHubs(expected, { 'chicago-il': { name: 'Chicago, IL' }, 'washington-dc': { name: 'Washington, DC', since: '2026-05-01' } });
  assert.deepEqual([...out.keys()], ['ames-ia', 'chicago-il', 'washington-dc']);
  assert.equal(out.get('ames-ia').indexed, false);
  assert.equal(out.get('ames-ia').hub, undefined);
  assert.deepEqual([out.get('chicago-il').indexed, out.get('chicago-il').stops], [true, [2]]);
  assert.deepEqual([out.get('washington-dc').indexed, out.get('washington-dc').stops, out.get('washington-dc').hub.since], [true, [], '2026-05-01']);
  assert.equal(expected.get('chicago-il').indexed, false, 'input untouched');
});

test('audit script passes regional shows and launched hubs to the city checks (BRO-6728)', () => {
  const src = readFileSync(new URL('../audit-tour-pages.js', import.meta.url), 'utf8');
  assert.match(src, /A\.checkCityPage\(\{[\s\S]*?\blocalShows\b/);
  assert.match(src, /A\.withHubs\(expected, hubs\)/);
  assert.match(src, /pool\(Array\.from\(pagesToCheck\.values\(\)\)/);
});

test('hub page h1 "<short> Theater" satisfies city-h1 though it omits the home city (BRO-9110)', () => {
  const { checkCityPage, parseCityPage } = require('./tour-page-audit.js');
  const run = (h1, hub) => checkCityPage({ url: '/tours/san-francisco-ca', page: { ...parseCityPage(hubHtml({})), h1 }, expected: { slug: 'san-francisco-ca', city: 'San Francisco, CA', stops: [], indexed: true, hub }, tours: [], schedules: {}, tickets: {}, todays: ['2026-11-02'], inSitemap: true, localShows: [] }).map(f => f.code).filter(c => c === 'city-h1');
  const hub = { name: 'San Francisco Bay Area', short: 'Bay Area' };
  assert.deepEqual(run('Bay Area Theater', hub), []);
  assert.deepEqual(run('Something Else', hub), ['city-h1']);
  assert.deepEqual(run('Bay Area Theater', undefined), ['city-h1']);
});
