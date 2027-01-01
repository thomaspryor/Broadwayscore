// BRO-9465 class guard: the first pass kept missing theupcoming reviews. Two causes, both replayed on every past case:
//  - its /feed/ holds 10 all-category items, so reviews scrolled off before a poll: read the theatre-category feed;
//  - the item was read but filed nowhere: "Cinderella at Sadler's Wells" (Matthew Bourne's Cinderella) and "Cirque Alice
//    at Southbank Centre" (stored house: the Royal Festival Hall, a hall of that building; BRO-7821).
import test from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([])); // tests pass their own shows; never the live data/shows.json
const { OUTLET_STRATEGY_CONFIG } = require('../outlet-listing-poller.js');
const { decideFiling } = require('./outlet-item-filing');
const { findMatchingShows } = require('./outlet-listing-helpers');
const ow = require('./outlet-opening-window');

test('theupcoming reads the theatre category feed plus deeper pages', () => {
  const c = OUTLET_STRATEGY_CONFIG.theupcoming;
  assert.strictEqual(c.strategy, 'rss');
  assert.match(c.url, /\/category\/theatre\/feed\/$/);
  const extra = (c.extraUrls || []).map(u => (typeof u === 'string' ? u : u.url));
  assert.ok(extra.some(u => /category\/theatre\/feed\/\?paged=2/.test(u)), 'needs page 2');
});

test('theupcoming backup feeds never spend the shared paid reads', () => {
  for (const u of OUTLET_STRATEGY_CONFIG.theupcoming.extraUrls) assert.strictEqual(u.noPaid, true, u.url || u);
});

// Every theupcoming case in data/audit/opening-grades.json firstPassMisses, plus Cirque Alice, with the article's own headline and date.
const CASES = [
  { id: 'ceilidh-the-musical-off-west-end-2026', title: 'Ceilidh The Musical', venue: 'Shoreditch Town Hall', previews: '2026-10-22', opened: '2026-10-29', date: '2026-10-31',
    path: '/2026/10/31/ceilidh-the-musical-at-shoreditch-town-hall-theatre-review/', headline: 'Ceilidh the Musical at Shoreditch Town Hall | Theatre review' },
  { id: 'nine-night-off-west-end-2026', title: 'Nine Night', venue: 'Kiln Theatre', previews: '2026-11-12', opened: '2026-11-20', date: '2026-11-21',
    path: '/2026/11/21/nine-night-at-kiln-theatre-theatre-review/', headline: 'Nine Night at Kiln Theatre | Theatre review' },
  { id: 'the-afronauts-west-end-2026', title: 'The Afronauts', venue: 'Royal Court', previews: '2026-11-14', opened: '2026-11-23', date: '2026-11-25',
    path: '/2026/11/25/the-afronauts-at-the-royal-court-theatre-theatre-review/', headline: 'The Afronauts at the Royal Court Theatre | Theatre review' },
  { id: 'matthew-bournes-cinderella-off-west-end-2026', title: "Matthew Bourne's Cinderella", venue: "Sadler's Wells", previews: '2026-12-01', opened: '2026-12-08', date: '2026-12-11',
    path: '/2026/12/11/cinderella-at-sadlers-wells-theatre-review/', headline: 'Cinderella at Sadler’s Wells | Theatre review' },
  { id: 'cirque-alice-west-end-2026', title: 'Cirque Alice', venue: 'Royal Festival Hall', previews: '2026-12-12', opened: '2026-12-15', date: '2026-12-16',
    path: '/2026/12/16/cirque-alice-at-southbank-centre-theatre-review/', headline: 'Cirque Alice at Southbank Centre | Theatre review' },
];
const toShow = (c) => ({ id: c.id, title: c.title, venue: c.venue, category: c.category || 'off-west-end', market: 'west-end', status: 'open', previewsStartDate: c.previews, openingDate: c.opened });
const PANTOS = [
  { id: 'cinderella-west-end-2026', title: 'Cinderella', venue: 'London Palladium', previews: '2026-12-05', opened: '2026-12-10' },
  { id: 'cinderella-lyric-hammersmith-off-west-end-2026', title: 'Cinderella', venue: 'Lyric Hammersmith Theatre', previews: '2026-11-14', opened: '2026-11-21' },
].map(toShow);

test('the old /feed/ keeps its items when the category feed is dead', () => {
  const old = OUTLET_STRATEGY_CONFIG.theupcoming.extraUrls.find(u => u.url.endsWith('.uk/feed/'));
  assert.strictEqual(old.rescuesPrimary, true);
});

test('every past case files to its own show only, daily and in the opening window', async () => {
  const shows = [...CASES.map(toShow), ...PANTOS];
  for (const c of CASES) {
    const now = Date.parse(`${c.date}T18:00:00Z`);
    for (const win of [false, true]) {
      const activeShows = win ? ow.selectWindowShows(shows, now) : shows;
      const { matchedShows } = await decideFiling({ url: `https://www.theupcoming.co.uk${c.path}`, headline: c.headline, publishDate: c.date, description: '' }, {
        outletId: 'theupcoming', outletCfg: OUTLET_STRATEGY_CONFIG.theupcoming, win, activeShows, feedPool: activeShows, liveShows: shows, allShows: shows, now, log: () => {},
        confirm: async () => [] }); // no page check may be needed: the site answers 403 to plain page reads
      assert.deepStrictEqual(matchedShows.map((s) => s.id), [c.id], `${c.id} (${win ? 'window' : 'daily'})`);
    }
  }
});

test('a headline without the creator needs the exact title, the show\'s own house and its run', () => {
  const bourne = toShow(CASES.find((c) => /bourne/.test(c.id)));
  const ids = (headline, publishDate = '2026-12-11', pool = [bourne]) => findMatchingShows(headline, '', pool, '', { publishDate }).map((s) => s.id);
  assert.deepStrictEqual(ids('Review: Cinderella at Sadler’s Wells'), [bourne.id]);
  assert.deepStrictEqual(ids('Cinderella at the London Palladium | Theatre review'), []);
  assert.deepStrictEqual(ids('Cinderella in Boots at Sadler’s Wells | Theatre review'), []);
  assert.deepStrictEqual(ids('Cinderella at Sadler’s Wells East | Theatre review'), []);
  assert.deepStrictEqual(ids('Cinderella at Sadler’s Wells extends run'), []);
  assert.deepStrictEqual(ids('Cinderella at Sadler’s Wells | Theatre review', '2025-12-11'), []);
  // A plain "Cinderella" at the same house is the better match.
  const plain = { ...bourne, id: 'cinderella-sadlers-wells', title: 'Cinderella' };
  assert.deepStrictEqual(ids('Cinderella at Sadler’s Wells | Theatre review', '2026-12-11', [bourne, plain]), [plain.id]);
});
