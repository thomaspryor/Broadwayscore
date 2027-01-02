// LIVE-DATA-LANE: checks the 2026 West End openings in data/shows.json against the returns table (BRO-10525).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { BEST_OF_RULES, WEST_END_RETURNS_2026, WEST_END_NEW_STAGINGS_2026, selectYearBestLists } = require('../../scripts/lib/year-top-ten.js');
const { normalizeTitle, namedOnAnyList } = require('../../scripts/lib/collection-tally.js');
const { collectionMarket } = require('../../scripts/lib/collection-market.js');
const finder = require('../../scripts/discover-collection-lists.js');
const { matchShowId, buildPrompt, ambiguousTitle } = finder;

test('a returning production is left out, a new staging is not', () => {
  const rows = [
    { id: 'war-horse-west-end-2026', title: 'War Horse', category: 'west-end', type: 'play', openingDate: '2026-06-02', criticScore: 99, reviewCount: 20, audienceScore: 99, audienceCount: 900 },
    { id: 'cyrano-de-bergerac-west-end-2026', title: 'Cyrano', category: 'west-end', type: 'play', openingDate: '2026-06-25', criticScore: 90, reviewCount: 20, audienceScore: 92, audienceCount: 900 },
    { id: 'tiny', title: 'Tiny Run', category: 'west-end', type: 'play', openingDate: '2026-04-12', criticScore: 95, reviewCount: 9, audienceScore: 98, audienceCount: 106 },
  ];
  const l = selectYearBestLists(rows, 2026, { ...BEST_OF_RULES['west-end'], today: '2026-12-31' });
  for (const k of ['critics', 'audiences', 'overall']) assert.deepEqual(l[k].map(r => r.id), ['cyrano-de-bergerac-west-end-2026'], k);
});

const raw = fs.existsSync(new URL('../../data/shows.json', import.meta.url)) ? JSON.parse(fs.readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8')) : null;
test('every 2026 West End opening with an earlier run of the same title is classified', { skip: !raw }, () => {
  const we = (raw.shows || raw).filter(s => s.category === 'west-end' && s.openingDate);
  const known = new Set([...Object.keys(WEST_END_RETURNS_2026), ...WEST_END_NEW_STAGINGS_2026]);
  const missing = we.filter(s => s.openingDate.startsWith('2026-') && ['play', 'musical'].includes(s.type) && !known.has(s.id)
    && we.some(o => o.id !== s.id && o.openingDate < s.openingDate && normalizeTitle(o.title) === normalizeTitle(s.title)));
  assert.deepEqual(missing.map(s => s.id), []);
});

const SHOWS = [
  { id: 'rent-ny', title: 'Rent', category: 'off-broadway', openingDate: '2026-02-01' },
  { id: 'rent-ldn', title: 'Rent', category: 'west-end', openingDate: '2026-10-08' },
];
test('a London collection matches London shows only, and New York stays the default', () => {
  assert.equal(matchShowId('Rent', SHOWS, 2026, '2026-12-20', 'london'), 'rent-ldn');
  assert.equal(matchShowId('Rent', SHOWS, 2026, '2026-12-20'), 'rent-ny');
  assert.equal(ambiguousTitle('Rent', SHOWS, 2026, 'london'), false);
  assert.throws(() => collectionMarket('lodnon'), /unknown collection market/);
});

test('the finder asks for lists from the collection\'s own city', () => {
  const ldn = buildPrompt({ year: 2026, market: 'london' }, 'https://x', 'text');
  assert.match(ldn, /best London or UK theatre/);
  assert.doesNotMatch(ldn, /London-only/);
  const ny = buildPrompt({ year: 2026 }, 'https://x', 'text');
  assert.match(ny, /best New York theater \(Broadway or Off-Broadway\) of 2026/);
  assert.match(ny, /London-only or regional-only/);
});

test('London list entries point at real shows, and hand matches say why', { skip: !raw }, () => {
  const c = require('../../data/collections.json').collections['best-of-2026-london'];
  const shows = raw.shows || raw;
  const ids = new Set(shows.map(s => s.id));
  for (const l of c.lists) for (const e of l.entries) {
    if (!e.showId) continue;
    assert.ok(ids.has(e.showId), `${l.id}: ${e.title} -> ${e.showId}`);
    if (!e.matchNote) assert.equal(matchShowId(e.title, shows, 2026, l.publishedDate || l.addedAt, 'london'), e.showId, `${l.id}: ${e.title}`);
  }
});

test('a show on a list is never called "on no list"', () => {
  const on = namedOnAnyList([{ entries: [{ title: 'Pride' }], alsoNamed: ['Garry Starr Classic Penguins'] }]);
  assert.equal(on('Pride'), true);
  assert.equal(on('Pride - Bridge Theatre'), true, 'a second venue of a named show');
  assert.equal(on('Garry Starr Classic Penguins'), true, 'named below the part we count');
  assert.equal(on('War Horse'), false);
});

test('London best-of pages use the West End header', async () => {
  require('tsx/cjs/api').register();
  const { getMarketFromPath } = require('../../src/hooks/useCurrentMarket');
  assert.equal(getMarketFromPath('/best-of-2026/west-end'), 'west-end');
  assert.equal(getMarketFromPath('/best-of-2026/west-end/critics'), 'west-end');
  assert.equal(getMarketFromPath('/collections/best-of-2026-london'), 'west-end');
  assert.equal(getMarketFromPath('/best-of-2026/off-broadway'), 'off-broadway');
  assert.equal(getMarketFromPath('/best-of-2026'), 'nyc');
  assert.equal(getMarketFromPath('/collections/best-of-2026'), 'nyc');
});

test('London picks elsewhere in the UK match a UK show, and a London show wins a shared title', () => {
  const s = (id, category, title, city, openingDate = '2026-07-09') => ({ id, category, title, city, openingDate, closingDate: '2026-12-01' });
  const shows = [s('fun-home-uk', 'regional', 'Fun Home', 'manchester-uk'), s('lear-owe', 'off-west-end', 'Lear'), s('lear-uk', 'regional', 'Lear', 'pitlochry-uk'),
    s('cats-us', 'regional', 'Ivanov', 'chicago-il'), s('hamlet-old', 'regional', 'Hamlet', 'leeds-uk', '2024-02-14')];
  const m = (t, market) => finder.matchShowId(t, shows, 2026, '2026-12-20', market);
  assert.equal(m('Fun Home', 'london'), 'fun-home-uk');
  assert.equal(m('Lear', 'london'), 'lear-owe');
  assert.equal(m('Ivanov', 'london'), null, 'a US regional run is not a London pick');
  assert.equal(m('Hamlet', 'london'), null, 'a run from an earlier year');
  assert.equal(m('Fun Home'), null, 'New York lists never match UK shows');
});

test('a London finder run with no working source goes red on its own', () => {
  const f = (o) => finder.runFailure({ attempted: 0, failures: [], roundupFailures: [], searchOnly: true, ...o });
  assert.match(f({ failures: ['every search query failed (15)'] }), /search/);
  assert.match(f({ attempted: 3, failures: ['a', 'b', 'c'] }), /every page failed/);
  assert.equal(f({ attempted: 1, failures: ['a'] }), null, 'one dead link is not a broken run');
  assert.equal(finder.shortOutlet('Time Out London'), finder.shortOutlet('Time Out'), 'one critic, one vote');
});

test('the real list pages feed the weekly art check with their closed shows', () => {
  const { collectionShowIds } = require('../../scripts/lib/live-art-audit.js');
  const ids = collectionShowIds(require('../../data/collections.json'));
  assert.ok(ids.has('mass-off-west-end-2026'));
  assert.ok(ids.size > 100);
});
