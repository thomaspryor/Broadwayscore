/**
 * BRO-9429: artsdesk files dance-led reviews under /dance/, so the /theatre-only
 * filter and listing never saw Matthew Bourne's Cinderella (found 4 days late by
 * audit-aggregator-gap). The poller must read the dance and opera sections.
 * Same fault again on 2026-12-16: Bill Bailey's review sits under /comedy/. And some reviews never say "review"
 * (End of the World and Hard-Boiled Wonderland): the listing keeps those and the page check decides.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const poller = require('./outlet-listing-poller.js');
const { extractListingUrls } = require('./lib/outlet-listing-helpers');

const { decideFiling } = require('./lib/outlet-item-filing');

const c = poller.OUTLET_STRATEGY_CONFIG.artsdesk;

test('artsdesk reads the dance, opera and comedy listings as well as theatre', () => {
  assert.equal(c.strategy, 'listing-html');
  assert.match(c.url, /theartsdesk\.com\/theatre$/);
  assert.ok(c.extraUrls.includes('https://theartsdesk.com/dance'));
  assert.ok(c.extraUrls.includes('https://theartsdesk.com/opera'));
  assert.ok(c.extraUrls.includes('https://theartsdesk.com/comedy'));
});

test('filter keeps the Cinderella dance review and theatre reviews, drops section pages', () => {
  const html = fs.readFileSync(new URL('./fixtures/artsdesk-dance-listing.html', import.meta.url), 'utf8');
  const urls = extractListingUrls(html, 'theartsdesk.com').filter((i) => c.urlFilter.test(i.url)).map((i) => i.url);
  assert.ok(urls.some((u) => u.includes('/dance/matthew-bournes-cinderella-sadlers-wells-review-')), 'Cinderella');
  assert.ok(c.urlFilter.test('https://theartsdesk.com/theatre/lives-others-adelphi-theatre-review-slick-staging'));
  assert.ok(!c.urlFilter.test('https://theartsdesk.com/dance'));
  assert.ok(!c.urlFilter.test('https://theartsdesk.com/film/some-film-review-x'));
});

test('the recovery census also lists artsdesk dance and opera reviews', () => {
  const src = require('./lib/outlet-census-sources.js');
  const reg = src.LONDON_SOURCES.artsdesk ? src.LONDON_SOURCES : src.SOURCES;
  const f = reg.artsdesk.urlFilter;
  assert.ok(f.test('https://theartsdesk.com/dance/matthew-bournes-cinderella-sadlers-wells-review-rhinestones-amid-rubble'));
  assert.ok(f.test('https://theartsdesk.com/theatre/lives-others-adelphi-theatre-review-slick-staging'));
  assert.ok(!f.test('https://theartsdesk.com/dance/best-2025-dance'));
  assert.ok(f.test('https://theartsdesk.com/comedy/bill-bailey-theatre-royal-haymarket-review-one-man-variety-show'));
});

const U = 'https://theartsdesk.com';
const show = (id, title, venue, openingDate, closingDate, extra = {}) => ({ id, title, venue, openingDate, previewsStartDate: openingDate, closingDate, status: 'open', category: 'west-end', market: 'west-end', ...extra });
const LIVES = show('the-lives-of-others-west-end-2026', 'The Lives of Others', 'Adelphi Theatre', '2026-10-29', '2027-01-09');
const CAROL = show('a-christmas-carol-west-end-2026', 'A Christmas Carol', 'The Old Vic', '2026-11-24', '2027-01-09');
const CINDERELLA = show('matthew-bournes-cinderella-off-west-end-2026', "Matthew Bourne's Cinderella", "Sadler's Wells", '2026-12-08', '2027-01-17', { category: 'off-west-end' });
const BAILEY = show('bill-bailey-vaudevillean-off-west-end-2026', 'Bill Bailey: Vaudevillean', 'Theatre Royal Haymarket', '2026-12-16', '2027-02-06');
const WONDERLAND = show('end-of-the-world-and-hard-boiled-wonderland-off-west-end-2026', 'End of the World and Hard-Boiled Wonderland', 'Barbican', '2026-10-08', '2026-10-31', { category: 'off-west-end' });
const SHOWS = [LIVES, CAROL, CINDERELLA, BAILEY, WONDERLAND];

// The poller's own listing read (section pages in, filtered links out) and its own filing decision, no network.
// Answers which shows an item files to; `checked` lists the shows sent to the page check, which here says yes.
async function firstPass(section, path, headline, day, win) {
  const html = `<h2><a href="${path}">${headline}</a></h2>`;
  const listingFetch = async (_id, url, filter) => (url === `${U}/${section}` ? extractListingUrls(html, 'theartsdesk.com').filter((i) => !filter || filter.test(i.url)) : []);
  const checked = [];
  const filed = [];
  for (const item of await poller.fetchViaListingConfig('artsdesk', c, { listingFetch })) {
    const r = await decideFiling(item, {
      outletId: 'artsdesk', outletCfg: c, win, activeShows: SHOWS, feedPool: SHOWS, liveShows: SHOWS, allShows: SHOWS, now: Date.parse(`${day}T23:00:00Z`), log: () => {},
      confirm: async (_u, cands) => { checked.push(...cands.map((x) => x.show.id)); return Object.assign(cands.map((x) => x.show), { pageDate: day }); },
    });
    filed.push(...r.matchedShows.map((s) => s.id));
  }
  return { filed, checked };
}

test('replay: every review the first pass missed is now found in its section and filed to its show', async () => {
  const missed = [
    ['theatre', '/theatre/lives-others-adelphi-theatre-review-slick-staging-saves-unwieldy-adaptation-hit-film', 'The Lives of Others, Adelphi Theatre review - slick staging saves an unwieldy adaptation of the hit film', '2026-11-02', LIVES],
    ['theatre', '/theatre/christmas-carol-old-vic-review-giles-terera-sensational-scrooge-rolls-royce-christmas-show', 'A Christmas Carol, Old Vic review - Giles Terera is a sensational Scrooge in this Rolls-Royce Christmas show', '2026-11-25', CAROL],
    ['dance', '/dance/matthew-bournes-cinderella-sadlers-wells-review-rhinestones-amid-rubble', "Matthew Bourne's Cinderella, Sadler's Wells review - rhinestones amid the rubble", '2026-12-11', CINDERELLA],
    ['comedy', '/comedy/bill-bailey-theatre-royal-haymarket-review-one-man-variety-show', 'Bill Bailey, Theatre Royal Haymarket review - one-man variety show', '2026-12-21', BAILEY],
  ];
  for (const [section, path, headline, day, s] of missed) {
    for (const win of [true, false]) assert.deepEqual((await firstPass(section, path, headline, day, win)).filed, [s.id], `${path} window=${win}`);
  }
});

test('a review that never says "review" is kept, but only the page check can file it', async () => {
  const path = '/theatre/end-world-and-hard-boiled-wonderland-barbican-highly-enjoyable-piece-theatrical-craftsmanship';
  for (const win of [true, false]) {
    const r = await firstPass('theatre', path, 'End of the World and Hard-Boiled Wonderland, Barbican - highly enjoyable piece of theatrical craftsmanship', '2026-10-10', win);
    assert.deepEqual(r, { filed: [WONDERLAND.id], checked: [WONDERLAND.id] }, `window=${win}`);
  }
  assert.ok(!c.urlFilter.test(U + path), 'search hits are not page-checked, so the strict filter still refuses it');
});

test('features, news, TV and round-ups are never read as reviews, even when the page check would say yes', async () => {
  for (const [path, headline] of [
    ['/theatre/robert-icke-staging-lives-others', 'Robert Icke on staging The Lives of Others'],
    ['/theatre/lives-others-transfer-broadway', 'The Lives of Others to transfer to Broadway'],
    ['/theatre/christmas-carol-old-vic-making-magic', 'A Christmas Carol at the Old Vic: making the magic'],
    ['/theatre/first-person-giles-terera-scrooge', 'First Person: Giles Terera on A Christmas Carol, Old Vic - and playing Scrooge'],
    ['/theatre/best-2026-theatre', 'Best of 2026: Theatre'],
    ['/theatre/christmas-carol-bbc-one', 'A Christmas Carol, BBC One - a chilly retelling'],
    ['/theatre/christmas-carol-old-vic', 'A Christmas Carol, Old Vic'],
  ]) {
    for (const win of [true, false]) assert.deepEqual(await firstPass('theatre', path, headline, '2026-11-26', win), { filed: [], checked: [] }, `${path} window=${win}`);
  }
});
