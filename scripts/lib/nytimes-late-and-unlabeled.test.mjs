// BRO-8125 class guard: the first pass kept missing NYT reviews for two reasons its earlier fixes left open.
//  1. NYT often posts on day 4-10 (Spring Awakening: opened 2026-12-13, posted 12-17 10:02 UTC; The Lives of Others +4d;
//     Blue Man Group +6d; Now You See Me Live +7d). The window poller read the feed but matched only shows 0-3 days old.
//  2. Some NYT reviews carry no "review" in headline or slug (The Lives of Others, Elektra), and the filter dropped them.
// Fixture: the live NYT Theater feed of 2026-12-22 (titles, links, dates, bylines, tags).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture: withShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', withShowsFixture([])); // tests pass their own shows; never the live data/shows.json
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const ow = require('./outlet-opening-window.js');
const h = require('./outlet-listing-helpers.js');
const poller = require('../outlet-listing-poller.js');
const { decideFiling, pageBudgetFor } = require('./outlet-item-filing.js');
const cfg = poller.OUTLET_STRATEGY_CONFIG.nytimes;
const feed = h.parseRssFeed(fs.readFileSync(new URL('../fixtures/nyt-theater-rss-2026-12-22.xml', import.meta.url), 'utf8'), new Date(0));

const pool = (outlet, shows, at) => {
  const t = Date.parse(at);
  return ow.poolForOutlet(outlet, ow.selectWindowShows(shows, t), ow.selectLateWindowShows(shows, t), t).map((s) => s.id);
};
const MISSES = [
  { id: 'spring-awakening-off-broadway-2026', category: 'off-broadway', openingDate: '2026-12-13', at: '2026-12-17T10:47:00Z' },
  { id: 'the-lives-of-others-west-end-2026', category: 'west-end', openingDate: '2026-10-29', at: '2026-11-02T13:47:00Z' },
  { id: 'blue-man-group-a-new-holiday-surprise-2026', category: 'broadway', openingDate: '2026-11-17', at: '2026-11-23T20:47:00Z' },
  { id: 'now-you-see-me-live-2026', category: 'broadway', openingDate: '2026-11-16', at: '2026-11-23T20:47:00Z' },
  { id: 'its-a-wonderful-life-a-live-radio-play-2026', category: 'broadway', openingDate: '2026-11-23', at: '2026-11-23T20:47:00Z' },
  { id: 'a-kidman-carol-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-30', at: '2026-12-01T16:47:00Z' },
  { id: 'msblackforpresident-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-08', at: '2026-11-10T10:47:00Z' },
  { id: 'clifford-odets-waiting-for-lefty-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-02', at: '2026-11-03T21:47:00Z' },
];

test('every missed show is in the NYT match pool of the window run right after its review went up', () => {
  for (const { at, ...show } of MISSES) assert.deepEqual(pool('nytimes', [show], at), [show.id], show.id);
  const [{ at: _at, ...spring }] = MISSES;
  assert.deepEqual(pool('nytimes', [spring], '2026-12-23T10:00:00Z'), [spring.id], 'day 10');
  assert.deepEqual(pool('nytimes', [spring], '2026-12-24T10:00:00Z'), [], 'day 11');
});

test('cousins: any other outlet matches a show 7 days past opening, as a late-only show', () => {
  // HOLE! (opened 2026-12-08), TheaterMania posted on day 7 and the sweep found it.
  const hole = { id: 'hole-off-broadway-2026', category: 'off-broadway', openingDate: '2026-12-08' };
  assert.deepEqual(pool('theatermania', [hole], '2026-12-15T21:00:00Z'), [hole.id]);
  assert.deepEqual(pool('theatermania', [hole], '2026-12-16T21:00:00Z'), []);
  const fresh = { id: 'fresh', category: 'off-broadway', openingDate: '2026-12-14' };
  assert.deepEqual([...ow.lateOnlyShowIds('theatermania', [fresh], [fresh, hole])], [hole.id]);
  assert.deepEqual([...ow.lateOnlyShowIds('nytimes', [fresh], [fresh, hole])], [], 'a named late publisher: its longer window is its normal one');
});

test('a lone day 4-7 opening starts no extra feed reads: the polled outlets are exactly the 0-3 day set plus the late publishers', () => {
  const now = Date.parse('2026-12-15T21:00:00Z');
  const outletStrategyConfig = Object.fromEntries(['exeunt-magazine', 'vulture', 'nytimes'].map((id) => [id, poller.OUTLET_STRATEGY_CONFIG[id]]));
  const wpApiConfig = { theatermania: poller.WP_API_CONFIG.theatermania };
  const mk = (id, openingDate) => ({ id, category: 'off-broadway', status: 'open', openingDate });
  const run = (allShows) => ow.windowRunOutlets({ windowShows: ow.selectWindowShows(allShows, now), lateShows: ow.selectLateWindowShows(allShows, now), allShows,
    allReviews: allShows.flatMap((s) => ['exeunt-magazine', 'vulture', 'nytimes', 'theatermania'].map((outletId) => ({ showId: s.id, outletId }))),
    outletStrategyConfig, wpApiConfig, now }).outlets.sort();
  const old = [mk('old', '2026-11-10'), mk('older', '2026-11-01')];
  assert.deepEqual(run([mk('day7', '2026-12-08'), ...old]), ['nytimes']);
  assert.deepEqual(run([mk('day6', '2026-12-09'), mk('day2', '2026-12-13'), ...old]), ['exeunt-magazine', 'nytimes', 'theatermania', 'vulture']);
  assert.deepEqual(run(old), []);
});

const NAMES = { 'Helen Shaw': 67, 'Elisabeth Vincentelli': 41, 'Laura Collins-Hughes': 54, 'Houman Barekat': 19, 'Brittani Samuel': 9, 'Roslyn Sulcas': 1 };
const critics = h.outletCritics(Object.entries(NAMES).flatMap(([criticName, n]) => Array(n).fill({ outletId: 'nytimes', criticName })), 'nytimes');
const BOX = ' Through Dec. 20 at the Polonsky Shakespeare Center, Brooklyn; tfana.org. Running time: 2 hours 10 minutes.';
const stats = () => ({ fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 });
const quiet = () => {};
// The poller's own skip rule, with nothing on disk filed or rejected (never the live data/).
const skipRule = (o) => poller.skipFilingCandidate({ reviewTextsDir: '/nonexistent-review-texts', isRejected: () => false, ...o });
// The real decision with the real page check (confirmOnPage); only the network is replaced: `page` is the article html, null = blocked.
const decide = async (item, { outletId = 'nytimes', page = null, cache = {}, budgets, ...ctx }) => {
  const b = budgets || { main: { stats: stats(), maxFetches: 30 }, late: { stats: stats(), maxFetches: ow.LATE_PAGE_CHECKS_PER_RUN } };
  const asked = [];
  const { matchedShows } = await decideFiling(item, { outletId, outletCfg: poller.OUTLET_STRATEGY_CONFIG[outletId] || poller.WP_API_CONFIG[outletId], critics, log: quiet, liveShows: ctx.allShows, ...ctx,
    skipCandidate: (showId) => skipRule({ showId, outletId, url: item.url, unconfirmedCache: cache }),
    confirm: (url, cands, { lateOnly, ...o }) => {
      asked.push(lateOnly ? 'late' : 'main');
      return poller.confirmOnPage(url, cands, pageBudgetFor({ lateOnly }, b).stats, { ...o, maxFetches: pageBudgetFor({ lateOnly }, b).maxFetches, unconfirmedCache: cache,
        fetcher: async () => { if (page === null) throw new Error('HTTP 403'); return page; } });
    } });
  return { ids: matchedShows.map((s) => s.id), asked, cache };
};
const reviewPage = (...titles) => `<html><body><h1>${titles.join(' and ')}</h1><p>${titles.map((x) => `${x}, directed by Dana Director`).join('. ')}.${BOX}</p></body></html>`;
const file = async (item, shows, page = reviewPage(...shows.map((s) => s.title))) => (await decide(item, { feedPool: shows, allShows: shows, page })).ids;
const show = (id, title, openingDate, category = 'off-broadway') => ({ id, title, openingDate, previewsStartDate: openingDate, category, status: 'open', creativeTeam: [{ name: 'Dana Director', role: 'Director' }] });
const elektra = show('elektra', 'Elektra', '2026-11-20');
const lives = show('lives', 'The Lives of Others', '2026-10-29', 'west-end');
const ELEKTRA = { headline: 'A Vibrating Rage Runs Through ‘Elektra’ and ‘La Distance’', author: 'Helen Shaw', publishDate: '2026-11-23', unlabeled: true,
  url: 'https://www.nytimes.com/2026/11/23/theater/elektra-la-distance-bam-theater-new-audience-brooklyn.html' };

test('a label-less NYT review is kept as a candidate and filed to the show its headline names', async () => {
  assert.deepEqual(poller.unlabeledFeedItems([ELEKTRA], cfg).map((i) => i.unlabeled), [true]);
  assert.deepEqual(await file(ELEKTRA, [elektra, lives]), ['elektra']);
});

test('a label-less review named only by its feed tag is filed; URL words never decide the show', async () => {
  const item = { unlabeled: true, headline: 'A Star Turn in London', author: 'Houman Barekat', publishDate: '2026-11-02', categories: ['The Lives of Others (Play)'],
    url: 'https://www.nytimes.com/2026/11/02/theater/elektra-something.html' };
  assert.deepEqual(await file(item, [{ ...elektra, openingDate: '2026-10-30' }, lives]), ['lives']);
  assert.deepEqual(await file({ ...item, categories: undefined }, [{ ...elektra, openingDate: '2026-10-30' }, lives]), []);
});

test('live feed: none of the label-less features and news is filed, even with every show they name just opened', async () => {
  const items = poller.unlabeledFeedItems(feed, cfg);
  assert.ok(items.length >= 8, `label-less items: ${items.length}`);
  const running = [show('galileo', 'Galileo', '2026-12-10', 'broadway'), show('inter-alia', 'Inter Alia', '2026-12-10', 'broadway'), show('midnight', 'Midnight', '2026-12-10'),
    show('finn', 'Finn', '2026-12-18'), show('bvsc', 'Buena Vista Social Club', '2026-12-10', 'broadway'), show('jb', 'Jersey Boys', '2026-12-18', 'broadway'), show('afgm', 'A Few Good Men', '2026-12-18', 'broadway'),
    show('lld', 'Les Liaisons Dangereuses', '2026-12-12', 'west-end'), show('bigfoot', 'Bigfoot Ripped My Dog in Half I Saw It', '2026-12-10')];
  for (const i of items) assert.deepEqual(await file(i, running), [], i.headline);
});

test('label-less gates: reporter byline, two bylines, news wording, profile tag, long show list, dates', async () => {
  const ok = (over) => file({ ...ELEKTRA, ...over }, [elektra]);
  assert.deepEqual(await ok({ author: 'Michael Paulson' }), []);
  assert.deepEqual(await ok({ author: 'Helen Shaw and Laura Collins-Hughes' }), []);
  assert.deepEqual(await ok({ author: 'Roslyn Sulcas' }), [], 'one review on file is not a critic');
  assert.deepEqual(await ok({ author: null }), []);
  assert.deepEqual(await ok({ headline: '‘Elektra’ Extends at BAM' }), []);
  assert.deepEqual(await ok({ categories: ['Elektra (Play)', 'Content Type: Personal Profile'] }), []);
  assert.deepEqual(await ok({ categories: ['A (Play)', 'B (Play)', 'C (Play)', 'Elektra (Play)'] }), []);
  assert.deepEqual(await ok({ publishDate: '2026-11-19' }), [], 'a feature before opening');
  assert.deepEqual(await ok({ publishDate: '2026-11-30' }), ['elektra'], 'day 10');
  assert.deepEqual(await ok({ publishDate: '2026-12-01' }), [], 'day 11');
  assert.deepEqual(await ok({ publishDate: null }), []);
});

test('a critic\'s feature naming the show is not filed: its page has no review info box', async () => {
  const feature = { ...ELEKTRA, headline: 'Elektra’s Director on Her Vision' };
  const page = '<html><body><h1>Elektra’s Director on Her Vision</h1><p>Elektra, says Dana Director, began in a rehearsal room.</p></body></html>';
  assert.deepEqual(await file(feature, [elektra], page), []);
  assert.deepEqual(await file(ELEKTRA, [elektra], page), [], 'whatever the headline says');
  const prose = page.replace('</p></body>', ' Through Dec. 20 rehearsals will continue for her next project.</p></body>');
  assert.deepEqual(await file(feature, [elektra], prose), [], 'a run date in ordinary prose is not the info box');
  assert.deepEqual(await file(feature, [elektra], page.replace('</p></body>', ' Running time: 2 hours.</p></body>')), [], 'nor is a bare running time');
  const openRun = page.replace('</p></body>', ' Elektra At the Shubert Theater, Manhattan; elektra.com . Running time: 2 hours.</p></body>');
  assert.deepEqual(await file(ELEKTRA, [elektra], openRun), ['elektra'], 'an open run has a box with no end date');
});

test('a label-less review whose text names none of the cast on file is confirmed by its info box: this title at this house', async () => {
  const at = { ...elektra, venue: 'Polonsky Shakespeare Center' };
  const page = (house) => `<html><body><p>Elektra burns.</p><p>Elektra Through Dec. 13 at the ${house}, Brooklyn; tfana.org . Running time: 1 hour 20 minutes.</p></body></html>`;
  assert.deepEqual(await file(ELEKTRA, [at], page('Polonsky Shakespeare Center')), ['elektra']);
  assert.deepEqual(await file(ELEKTRA, [at], page('Duke of York’s Theater')), [], 'another production');
});

test('a failed label-less page holds only the shows it was tried for', async (t) => {
  const { cache } = await decide(ELEKTRA, { feedPool: [elektra], allShows: [elektra] });
  const skip = (showId) => skipRule({ showId, outletId: 'nytimes', url: ELEKTRA.url, unconfirmedCache: cache });
  assert.deepEqual([skip('elektra'), skip('la-distance')], [true, false]);
  const file = path.join(makeTmpDir(t, 'bro8125-'), 'cache.json');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({ logic: 'x', entries: cache }));
  assert.equal(Object.keys(poller.loadUnconfirmedCache(file, now, 'x')).length, 1);
  assert.equal(Object.keys(poller.loadUnconfirmedCache(file, now + 25 * 3600e3, 'x')).length, 0, 'one day, not seven');
});

test('NYT page blocked: a label-less item is held and tried again a day later, never filed on its headline', async () => {
  const run = (cache) => decide(ELEKTRA, { feedPool: [elektra], allShows: [elektra], page: null, cache });
  const first = await run({});
  assert.deepEqual([first.ids, first.asked], [[], ['main']]);
  assert.deepEqual((await run(first.cache)).asked, [], 'same day: no second fetch');
  assert.deepEqual(await file({ ...ELEKTRA, unlabeled: false }, [elektra], null), ['elektra'], 'an item the review-word filter kept needs no page');
});

// Day 4-7 shows at outlets with no late window of their own, through the opening-window path.
const NOW = Date.parse('2026-12-15T21:00:00Z');
const hole = { ...show('hole-2026', 'Hole in the Ground', '2026-12-08'), previewsStartDate: '2026-11-28' };
const press = { ...show('press-2026', 'Midnight Orchard', '2026-12-14'), previewsStartDate: '2026-12-04' };
const windowCtx = (shows) => ({ win: true, now: NOW, allShows: shows, liveShows: shows.filter((s) => s.status !== 'closed'),
  activeShows: ow.selectWindowShows(shows, NOW), lateShows: ow.selectLateWindowShows(shows, NOW) });
const itemFor = (s, over) => ({ url: `https://example.com/${s.id}`, headline: `Review: ${s.title}`, publishDate: '2026-12-15', ...over });

test('day 4-7: outlets that page-confirm everything, undated-sitemap items and closed shows and plain title matches are all filed only after a page check', async () => {
  const page = reviewPage(hole.title);
  assert.deepEqual(ow.selectWindowShows([hole], NOW), [], 'past the normal window');
  assert.ok(!poller.WP_API_CONFIG.theatermania.pageConfirmAll);
  const at = (item, over) => decide(item, { ...windowCtx([hole]), outletId: 'theatermania', page, ...over });
  const plain = await at(itemFor(hole));
  assert.deepEqual([plain.ids, plain.asked], [[hole.id], ['late']], 'a plain title match needs its page too');
  assert.deepEqual((await at(itemFor(hole), { page: null })).ids, [], 'blocked');
  assert.deepEqual((await at(itemFor(hole), { page: '<p>Hole in the Ground, another company\'s staging in Leeds.</p>' })).ids, [], 'another production');
  for (const headline of [`Why ${hole.title} Is Extending`, `${hole.title} Extends Off-Broadway Run`]) {
    const r = await at(itemFor(hole, { headline }));
    assert.deepEqual([r.ids, r.asked], [[], []], headline);
  }
  const day1 = await decide(itemFor(press), { ...windowCtx([press]), outletId: 'theatermania' });
  assert.deepEqual([day1.ids, day1.asked], [[press.id], []], 'days 0-3 are unchanged: a title match needs no page');
  for (const outletId of ['vulture', 'exeunt-magazine', 'theatrely', 'artsfuse', 'cititour']) {
    assert.equal(poller.OUTLET_STRATEGY_CONFIG[outletId].pageConfirmAll, true, outletId);
    const r = await decide(itemFor(hole), { ...windowCtx([hole]), outletId, page });
    assert.deepEqual([r.ids, r.asked], [[hole.id], ['late']], outletId);
    assert.deepEqual((await decide(itemFor(hole), { ...windowCtx([hole]), outletId, page: null })).ids, [], outletId + ' blocked');
  }
  const undated = await decide(itemFor(hole, { dateUntrusted: true }), { ...windowCtx([hole]), outletId: 'theatermania', page });
  assert.deepEqual([undated.ids, undated.asked], [[hole.id], ['late']]);
  const closed = { ...hole, status: 'closed', closingDate: '2026-12-14' };
  const shut = await decide(itemFor(closed), { ...windowCtx([closed]), outletId: 'theatermania', page });
  assert.deepEqual([shut.ids, shut.asked], [[hole.id], ['late']]);
});

test('day 4-7 page checks have their own small budget and leave press night\'s alone', async () => {
  const budgets = { main: { stats: stats(), maxFetches: 30 }, late: { stats: stats(), maxFetches: ow.LATE_PAGE_CHECKS_PER_RUN } };
  const shows = [hole, press];
  const run = (s, n) => decide(itemFor(s, { url: `https://example.com/${s.id}/${n}` }), { ...windowCtx(shows), outletId: 'vulture', page: reviewPage(s.title), budgets });
  const late = [];
  for (let n = 0; n < 5; n++) late.push((await run(hole, n)).ids.length);
  assert.deepEqual(late, [1, 1, 1, 0, 0]);
  assert.deepEqual([budgets.late.stats.overBudget, budgets.main.stats.fetched], [2, 0]);
  const fresh = await run(press, 0);
  assert.deepEqual([fresh.ids, fresh.asked, budgets.main.stats.fetched], [[press.id], ['main'], 1]);
  assert.ok(ow.LATE_PAGE_CHECKS_PER_RUN < ow.DEFAULT_MAX_PAID / 2);
});
