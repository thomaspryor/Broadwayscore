/**
 * BRO-8828, two gaps:
 * 1. Match window: Monument (West End, opened 2026-12-09) was reviewed on day 4, past the old 3-day West End window.
 * 2. Feed depth: the Squarespace RSS holds only the latest 20 posts (~3 days). Lear (posted 2026-12-02) had scrolled
 *    off page 1 when the show was added to shows.json on 2026-12-05, so the poller must also read ?page=2.. .
 * Not gaps: Cranford's 2026-11-04 "miss" was a casting announcement (the poller filed the real 11-15 review), and
 * The Lives of Others was filed by the daily poller in the same minutes as the sweep, before the window poller existed.
 * The fixture is a trimmed live copy of https://www.westendbestfriend.co.uk/news?format=rss&page=2 (2026-12-06).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('./lib/shows-json-fixture.js').useShowsFixture([]));
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed, findMatchingShows } = require('./lib/outlet-listing-helpers');
const ow = require('./lib/outlet-opening-window');
const { decideFiling } = require('./lib/outlet-item-filing');

const cfg = poller.OUTLET_STRATEGY_CONFIG['west-end-best-friend'];

test('west-end-best-friend reads older feed pages, not just the latest 20 posts', () => {
  const urls = (cfg.extraUrls || []).map((e) => (typeof e === 'string' ? e : e.url));
  assert.ok(urls.length >= 3, 'needs ?page=2..4 to reach back ~11 days');
  assert.ok(urls.includes('https://www.westendbestfriend.co.uk/news?format=rss&page=2'));
  for (const id of ['west-end-best-friend', 'theatreandtonic']) {
    const c = poller.OUTLET_STRATEGY_CONFIG[id];
    assert.ok(c.extraUrls.length >= 3 && c.extraUrls.every((e) => e.noPaid && /[?&]format=rss&page=\d$/.test(e.url)), id + ': deep pages must be well-formed and not spend the paid-fetch budget');
  }
});

test('page-2 fixture yields the Lear review through the outlet urlFilter', () => {
  const xml = fs.readFileSync(new URL('./fixtures/west-end-best-friend-feed-page2.xml', import.meta.url), 'utf8');
  const urls = parseRssFeed(xml, new Date('2026-01-01')).map((i) => i.url).filter((u) => cfg.urlFilter.test(u));
  assert.ok(urls.some((u) => u.endsWith('/news/review-lear-the-yard-theatre')), urls.join(','));
});

// Class guard (BRO-8828): any listing config on a Squarespace feed (?format=rss) must page back, since the feed
// caps at 20 posts. Fails if a new Squarespace outlet is added without extraUrls, or either fix is reverted.
test('every Squarespace ?format=rss outlet reads older pages', () => {
  const missing = Object.entries(poller.OUTLET_STRATEGY_CONFIG)
    .filter(([, c]) => c.strategy === 'rss' && /[?&]format=rss/.test(c.url) && !(c.extraUrls || []).length)
    .map(([id]) => id)
    // Checked 2026-12-06: reviewsgate's 20 items span a month (low volume, no gap); off-off-online and
    // unmissabletheatre return 0 items to a plain fetch (a separate fault, not feed depth).
    .filter((id) => !['off-off-online', 'unmissabletheatre', 'reviewsgate'].includes(id));
  assert.deepEqual(missing, []);
});

// Monument went up 2026-12-13 07:33 UTC. The 08:27 window run read the item and dropped it: the show, on day 4, was
// not in the match pool. Two layers keep it matchable: the 7-day West End window (BRO-8828) and FEED_LATE_DAYS (BRO-8125).
const monument = { id: 'monument-west-end-2026', title: 'Monument', venue: 'Royal Court Theatre', category: 'west-end', market: 'west-end', status: 'open', openingDate: '2026-12-09' };
const poolAt = (show, iso) => {
  const t = Date.parse(iso);
  return ow.poolForOutlet('west-end-best-friend', ow.selectWindowShows([show], t), ow.selectLateWindowShows([show], t), t);
};

test('a day-4 West End review (Monument) is matched by the opening-window run', () => {
  const pool = poolAt(monument, '2026-12-13T08:27:00Z');
  const hit = findMatchingShows('Review: MONUMENT, Royal Court Theatre', '/news/review-monument-royal-court-theatre', pool, '', { publishDate: '2026-12-13' });
  assert.deepEqual(hit.map((s) => s.id), ['monument-west-end-2026']);
});

// Reverting 'west-end' in WINDOW_DAYS_BY_CATEGORY fails the next two tests.
test('a day-4 West End show is in the normal window, so it alone gets the outlet read; it stays page-checked', () => {
  const t = Date.parse('2026-12-13T08:27:00Z');
  const allShows = [monument];
  const windowShows = ow.selectWindowShows(allShows, t);
  const lateShows = ow.selectLateWindowShows(allShows, t);
  const pool = ow.poolForOutlet('west-end-best-friend', windowShows, lateShows, t);
  assert.deepEqual([...ow.lateOnlyShowIds('west-end-best-friend', windowShows, pool, t)], [monument.id]);
  const day3 = Date.parse('2026-12-12T08:27:00Z');
  assert.deepEqual([...ow.lateOnlyShowIds('west-end-best-friend', [monument], [monument], day3)], [], 'day 3: title match is enough');
  const { outlets } = ow.windowRunOutlets({ windowShows, lateShows, allShows, now: t, wpApiConfig: {},
    allReviews: allShows.map((s) => ({ showId: s.id, outletId: 'west-end-best-friend' })),
    outletStrategyConfig: { 'west-end-best-friend': cfg } });
  assert.deepEqual(outlets, ['west-end-best-friend']);
});

test('London markets share one window length: day 7 in, day 8 out; Broadway stays at 3 days', () => {
  const inWindow = (category, iso) => ow.selectWindowShows([{ ...monument, category }], Date.parse(iso)).length === 1;
  for (const category of ['west-end', 'off-west-end']) {
    assert.equal(inWindow(category, '2026-12-16T12:00:00Z'), true, category + ' day 7');
    assert.equal(inWindow(category, '2026-12-17T12:00:00Z'), false, category + ' day 8');
  }
  assert.equal(inWindow('broadway', '2026-12-12T12:00:00Z'), true);
  assert.equal(inWindow('broadway', '2026-12-13T12:00:00Z'), false);
});

test('an undated West End show stays in the window for 17 + 7 days from previews start', () => {
  const undated = { ...monument, openingDate: null, previewsStartDate: '2026-11-01' };
  assert.equal(ow.selectWindowShows([undated], Date.parse('2026-11-25T12:00:00Z')).length, 1);
  assert.equal(ow.selectWindowShows([undated], Date.parse('2026-11-26T12:00:00Z')).length, 0);
});

// Days 4-7 keep BRO-8125's page check: nothing is filed on the title alone, and features are refused by headline.
test('day 5 West End: a review is filed only when its page confirms it, on the late budget; a feature never is', async () => {
  const day5 = Date.parse('2026-12-14T12:00:00Z');
  const asked = [];
  const file = async (headline, slug, confirms) => (await decideFiling(
    { url: 'https://www.westendbestfriend.co.uk/news/' + slug, headline, publishDate: '2026-12-14' },
    { outletId: 'west-end-best-friend', outletCfg: cfg, win: true, now: day5, log: () => {},
      activeShows: ow.selectWindowShows([monument], day5), lateShows: ow.selectLateWindowShows([monument], day5), liveShows: [monument], allShows: [monument],
      confirm: async (_url, cands, o) => { asked.push(o.lateOnly); return confirms ? cands.map((c) => c.show || c) : []; } })).matchedShows.map((s) => s.id);
  const review = ['Review: MONUMENT, Royal Court Theatre', 'review-monument-royal-court-theatre'];
  assert.deepEqual(await file(...review, true), [monument.id]);
  assert.deepEqual(await file(...review, false), []);
  assert.deepEqual(asked, [true, true]);
  assert.deepEqual(await file('Why Monument is extending at the Royal Court', 'why-monument-is-extending', true), []);
});

test('outlets read only for a day 4-7 West End show come last, after the press-night outlets and the late publishers', () => {
  const t = Date.parse('2026-12-13T08:27:00Z');
  const older = { ...monument, id: 'older-west-end-2026', openingDate: '2026-11-10' };
  const opened = { ...monument, id: 'opened-2026', category: 'broadway', market: 'broadway', openingDate: '2026-12-12' };
  const opened2 = { ...opened, id: 'opened2-2026', openingDate: '2026-11-12' };
  const rss = { strategy: 'rss', url: 'https://example.com/feed' };
  const filed = (outletId, shows) => shows.map((s) => ({ showId: s.id, outletId }));
  const run = (allShows) => ow.windowRunOutlets({ windowShows: ow.selectWindowShows(allShows, t), lateShows: ow.selectLateWindowShows(allShows, t), allShows, now: t, wpApiConfig: {},
    outletStrategyConfig: { 'london-only': rss, 'mostly-london': rss, 'broadway-only': rss, 'one-minute-critic': rss },
    allReviews: [...filed('london-only', [monument, older]), ...filed('mostly-london', [monument, older, opened]), ...filed('broadway-only', [opened, opened2])] }).outlets;
  assert.deepEqual(run([monument, older, opened, opened2]), ['broadway-only', 'mostly-london', 'one-minute-critic', 'london-only']);
  assert.deepEqual(run([monument, older]), ['one-minute-critic', 'london-only', 'mostly-london'], 'no press night: late publishers first');
});
