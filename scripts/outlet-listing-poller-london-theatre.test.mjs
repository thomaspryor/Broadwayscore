/**
 * BRO-7470: london-theatre sat in SKIP_OUTLETS ("dedicated scraper") with no
 * scraper behind it, so the first pass missed it on Ceilidh, Julius Caesar and
 * Dogstar (all later found by audit-aggregator-gap). It must be polled via its
 * /reviews listing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([])); // tests pass their own shows; never the live data/shows.json
const poller = require('./outlet-listing-poller.js');
const { extractListingUrls } = require('./lib/outlet-listing-helpers');

test('london-theatre is not skipped by the listing poller', () => {
  assert.equal(poller.SKIP_OUTLETS.has('london-theatre'), false);
});

test('every SKIP_OUTLETS entry has a named owner scraper', () => {
  const owners = { broadwayworld: 1, 'london-box-office': 1, loureviews: 1 };
  for (const id of poller.SKIP_OUTLETS) assert.ok(owners[id], `${id} skipped without a known dedicated scraper`);
});

test('london-theatre has a listing-html strategy on /reviews', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG['london-theatre'];
  assert.equal(c.strategy, 'listing-html');
  assert.match(c.url, /londontheatre\.co\.uk\/reviews$/);
});

test('listing fixture yields the missed Off-West End reviews', () => {
  const c = poller.OUTLET_STRATEGY_CONFIG['london-theatre'];
  const html = fs.readFileSync(new URL('./fixtures/londontheatre-reviews-listing.html', import.meta.url), 'utf8');
  const urls = extractListingUrls(html, 'londontheatre.co.uk').filter((i) => c.urlFilter.test(i.url)).map((i) => i.url);
  assert.ok(urls.some((u) => u.includes('/reviews/ceilidh-the-musical-review-shoreditch-town-hall')), 'Ceilidh');
  assert.ok(urls.some((u) => u.includes('/reviews/dogstar-review-hampstead-theatre')), 'Dogstar');
  assert.ok(!urls.some((u) => /\/reviews(\?|$)/.test(u)), 'index page itself excluded');
});

// ---- BRO-7470 follow-up: Nine Night (2026-11-20 press night) was missed AFTER the fix above.
// The /reviews page is served with s-maxage=180 + stale-while-revalidate=43200, so the
// 09:46Z and 11:01Z window reads got Vercel's STALE copy (the list as of the previous read)
// and the hourly aggregator-gap sweep filed the review first. A stale read must re-read.
const { cdnStaleness } = require('./lib/cdn-staleness');
const { findMatchingShows } = require('./lib/outlet-listing-helpers');

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const LT_CC = 'public, max-age=0, s-maxage=180, stale-while-revalidate=43200, must-revalidate';

test('cdnStaleness reads real CDN headers', () => {
  // londontheatre.co.uk 2026-12-05, after the 180s s-maxage had passed
  assert.equal(cdnStaleness({ 'x-vercel-cache': 'STALE', age: '209', 'cache-control': LT_CC }).stale, true);
  assert.equal(cdnStaleness({ 'x-vercel-cache': 'HIT', age: '23', 'cache-control': LT_CC }).stale, false);
  assert.equal(cdnStaleness({ 'x-vercel-cache': 'MISS', age: '0', 'cache-control': LT_CC }).stale, false);
  // age past s-maxage with no vendor header (another CDN)
  assert.equal(cdnStaleness({ age: '4000', 'cache-control': LT_CC }).stale, true);
  // Evening Standard via Cloudflare: 29h old but inside its 7-day s-maxage, a HIT the origin purges on publish
  assert.equal(cdnStaleness({ 'cf-cache-status': 'HIT', age: '106363', 'cache-control': 'stale-if-error=604800, public, stale-while-revalidate=3600, max-age=60, s-maxage=604800' }).stale, false);
  assert.equal(cdnStaleness({ 'cache-control': 'max-age=1800' }).stale, false); // no age header
  // Next.js default on a CDN HIT: max-age=0 is the browser's lifetime, not a stale signal
  assert.equal(cdnStaleness({ 'x-vercel-cache': 'HIT', age: '40', 'cache-control': 'public, max-age=0, must-revalidate' }).stale, false);
  assert.equal(cdnStaleness(undefined).stale, false);
});

test('Nine Night: a stale /reviews read re-reads and the first pass gets the review', async () => {
  const c = poller.OUTLET_STRATEGY_CONFIG['london-theatre'];
  assert.equal(c.usePlainFetch, true, 'london-theatre is read with the plain fetch this guard covers');
  const responses = [
    { body: fixture('londontheatre-reviews-listing-2026-11-21-stale.html'), headers: { 'x-vercel-cache': 'STALE', age: '4500', 'cache-control': LT_CC } },
    { body: fixture('londontheatre-reviews-listing-2026-11-21-fresh.html'), headers: { 'x-vercel-cache': 'HIT', age: '5', 'cache-control': LT_CC } },
  ];
  let reads = 0;
  const fetcher = async () => responses[Math.min(reads++, responses.length - 1)];
  const sleeps = [];
  const plainFetch = (u, t) => poller.fetchFreshPlain(u, t, { fetcher, sleep: async (ms) => { sleeps.push(ms); } });
  const items = await poller.fetchViaListingHtml('london-theatre', c.url, c.urlFilter, true, { plainFetch });
  assert.equal(reads, 2, 'stale copy was re-read once');
  assert.equal(sleeps.length, 1);
  const nn = items.find((i) => i.url.endsWith('/reviews/nine-night-review-kiln-theatre'));
  assert.ok(nn, 'Nine Night link read from the re-rendered list');
  const nineNight = { id: 'nine-night-off-west-end-2026', title: 'Nine Night', category: 'off-west-end', status: 'open', openingDate: '2026-11-20', venue: 'Kiln Theatre' };
  const matched = findMatchingShows(nn.headline, new URL(nn.url).pathname, [nineNight], '', { publishDate: '2026-11-21' });
  assert.deepEqual(matched.map((s) => s.id), ['nine-night-off-west-end-2026']);
});

test('a fresh read is not re-read, and a stale copy stays usable when the re-read fails', async () => {
  let reads = 0;
  const fresh = await poller.fetchFreshPlain('u', 1, { fetcher: async () => { reads++; return { body: 'FRESH', headers: { 'x-vercel-cache': 'HIT', age: '10', 'cache-control': LT_CC } }; }, sleep: async () => {} });
  assert.equal(fresh, 'FRESH'); assert.equal(reads, 1);
  let n = 0;
  const kept = await poller.fetchFreshPlain('u', 1, { fetcher: async () => { if (n++) throw new Error('boom'); return { body: 'OLD', headers: { 'x-vercel-cache': 'STALE' } }; }, sleep: async () => {} });
  assert.equal(kept, 'OLD');
  // never loops forever on a CDN that keeps saying STALE
  let m = 0;
  await poller.fetchFreshPlain('u', 1, { fetcher: async () => { m++; return { body: 'X', headers: { 'x-vercel-cache': 'STALE' } }; }, sleep: async () => {} });
  assert.equal(m, 3);
});

// ---- BRO-7470 follow-up 2: Matthew Bourne's Cinderella (2026-12-08 press night) was missed AFTER both fixes above.
// The listing read DID carry the review (published 2026-12-11T00:00Z), but its headline is
// "'Matthew Bourne's New Adventures – Cinderella' review" and its slug
// "matthew-bournes-new-adventures-cinderella-review-sadlers-wells": the stored title "Matthew Bourne's Cinderella"
// never appears whole, so the item filed to the two panto Cinderellas (both later flagged wrongShow by hand) and the
// hourly aggregator-gap sweep filed Bourne's at 11:02Z.
const lt = (id, title, extra = {}) => ({ id, title, status: 'open', category: id.includes('off-west-end') ? 'off-west-end' : 'west-end', openingDate: '2026-12-08', previewsStartDate: '2026-12-01', ...extra });
const cinderellas = [
  lt('cinderella-west-end-2026', 'Cinderella', { venue: 'London Palladium' }),
  lt('cinderella-lyric-hammersmith-off-west-end-2026', 'Cinderella', { venue: 'Lyric Hammersmith' }),
  lt('cinderella-buttons-undone-off-west-end-2026', 'Cinderella: Buttons Undone!'),
  lt('matthew-bournes-cinderella-off-west-end-2026', "Matthew Bourne's Cinderella", { venue: "Sadler's Wells", creativeTeam: [{ name: 'Matthew Bourne', role: 'Director' }] }),
];
const BOURNE_HEADLINE = '\u0027Matthew Bourne\u2019s New Adventures \u2013 Cinderella\u0027 review \u2014 a lush 1940s fairy tale treat';
const BOURNE_SLUG = '/reviews/matthew-bournes-new-adventures-cinderella-review-sadlers-wells';

test("Bourne's Cinderella: londontheatre's listing item files to Bourne's show, not the pantos", () => {
  const ids = findMatchingShows(BOURNE_HEADLINE, BOURNE_SLUG, cinderellas, '', { publishDate: '2026-12-11' }).map((s) => s.id);
  assert.deepEqual(ids, ['matthew-bournes-cinderella-off-west-end-2026']);
  // the gap form reads the headline only: a title is never inferred from URL words (REVIEW.md rule 4)
  assert.ok(!findMatchingShows('', BOURNE_SLUG, cinderellas, '', { publishDate: '2026-12-11' }).some((s) => s.id === 'matthew-bournes-cinderella-off-west-end-2026'));
});

test('a panto Cinderella review still files to the panto, never to Bourne', () => {
  const ids = findMatchingShows("'Cinderella' review \u2014 the Lyric's panto is a riot", '/reviews/cinderella-review-lyric-hammersmith-2026', cinderellas, '', { publishDate: '2026-12-05' }).map((s) => s.id);
  assert.ok(!ids.includes('matthew-bournes-cinderella-off-west-end-2026'), ids.join());
  assert.ok(ids.includes('cinderella-lyric-hammersmith-off-west-end-2026'), ids.join());
});

test('creator form needs the creator: more than 3 words apart, or a one-word non-team owner, does not match', () => {
  const bourne = cinderellas.slice(3);
  assert.deepEqual(findMatchingShows("Matthew Bourne's company returns with a brand new Cinderella", '/x', bourne, '', { publishDate: '2026-12-11' }), []);
  const wl = [lt('its-a-wonderful-life-west-end-2026', "It's a Wonderful Life")];
  assert.deepEqual(findMatchingShows("It's not a wonderful life review", '/reviews/its-not-a-wonderful-life-review', wl, '', { publishDate: '2026-12-11' }), []);
  const disney = [lt('disneys-aladdin-west-end-2026', "Disney's Aladdin")];
  assert.deepEqual(findMatchingShows("Disney's big new Aladdin review", '/reviews/x', disney, '', { publishDate: '2026-12-11' }), []);
});

test('a title-internal possessive ("No Man\u2019s Land") is not a creator form', () => {
  const nml = [lt('no-mans-land-off-west-end-2026', "No Man's Land")];
  assert.deepEqual(findMatchingShows("No man's dream of a promised land review", '/reviews/x', nml, '', { publishDate: '2026-12-11' }), []);
});

test('creator named without the possessive does not own the title (Jitney review naming "August Wilson before Fences")', () => {
  const fences = [lt('august-wilsons-fences-off-west-end-2026', "August Wilson's Fences", { creativeTeam: [{ name: 'August Wilson', role: 'Playwright' }] })];
  assert.deepEqual(findMatchingShows('Jitney review', '/jitney-broadway-review-august-wilson-before-fences-and-running-on-all-cylinders/', fences, '', { publishDate: '2026-12-11' }), []);
  const hamlet = [lt('teatro-la-plazas-hamlet-regional-2027', "Teatro La Plaza's Hamlet")];
  assert.deepEqual(findMatchingShows('', '/theatre-reviews/chicago-shakespeare-teatro-la-plaza-presents-hamlet-reviewed/', hamlet, '', { publishDate: '2026-12-11' }), []);
  // a separator word in the gap ends the form (Codex ship-check repro)
  assert.deepEqual(findMatchingShows('August Wilson\u2019s Jitney review: before Fences', '/x', fences, '', { publishDate: '2026-12-11' }), []);
});

test('headline and slug are judged apart: a shortened slug does not re-admit the pantos; a headline naming both keeps both', () => {
  const ids = findMatchingShows(BOURNE_HEADLINE, '/reviews/cinderella-review-sadlers-wells', cinderellas, '', { publishDate: '2026-12-11' }).map((s) => s.id);
  assert.deepEqual(ids, ['matthew-bournes-cinderella-off-west-end-2026']);
  const both = findMatchingShows("Matthew Bourne's New Adventures Cinderella and the Palladium Cinderella: festive double review", '/reviews/x', cinderellas, '', { publishDate: '2026-12-11' }).map((s) => s.id);
  assert.ok(both.includes('matthew-bournes-cinderella-off-west-end-2026') && both.includes('cinderella-west-end-2026'), both.join());
});

test("a bare-apostrophe owner (Charles Dickens') gets no gap form: 'Charles Dickens adapted by X: A Christmas Carol' is not it", () => {
  const cc = [lt('charles-dickens-a-christmas-carol-regional-2026', "Charles Dickens' A Christmas Carol", { creativeTeam: [{ name: 'Charles Dickens', role: 'Author' }] })];
  assert.deepEqual(findMatchingShows('Charles Dickens adapted by Jack Thorne: A Christmas Carol review', '/reviews/x', cc, '', { publishDate: '2026-12-11' }), []);
});

test("a double bill joined by 'and' keeps the plain show: 'Matthew Bourne's Swan Lake and Cinderella'", () => {
  const pool = [...cinderellas, lt('matthew-bournes-swan-lake-west-end-2026', "Matthew Bourne's Swan Lake", { creativeTeam: [{ name: 'Matthew Bourne', role: 'Director' }] })];
  const ids = findMatchingShows("Matthew Bourne's Swan Lake and Cinderella review", '/reviews/x', pool, '', { publishDate: '2026-12-11' }).map((s) => s.id);
  assert.ok(!ids.includes('matthew-bournes-cinderella-off-west-end-2026'), ids.join());
  assert.ok(ids.includes('cinderella-west-end-2026'), ids.join());
});

// ---- BRO-7470 follow-up 3: the same cross-filing in the other direction. londontheatre's 2026-12-22 headline names the
// house by one word only ("the Palladium panto"), so the daily poll matched the Lyric Hammersmith panto as well.
const { preferNamedVenue } = require('./lib/outlet-listing-helpers');
const PALLADIUM = ["'Cinderella' review \u2014 French and Saunders are a glass act in the Palladium panto", '/reviews/cinderella-review-french-saunders-julian-clary-palladium-panto'];
const keptIds = (pool, [headline, slug]) => preferNamedVenue(pool, headline, slug, { allShows: cinderellas }).map((s) => s.id);
const [palladium, lyric] = cinderellas;

test('a headline naming the house by one distinctive word files to that house only', () => {
  assert.deepEqual(keptIds([palladium, lyric], PALLADIUM), [palladium.id]);
  assert.deepEqual(keptIds([palladium, lyric], ["'Cinderella' review \u2014 a riot", '/reviews/cinderella-review-hammersmith-panto']), [lyric.id]);
});

test('the one-word house rule only breaks ties: no house word keeps both, a lone match is never dropped', () => {
  assert.deepEqual(keptIds([palladium, lyric], ["'Cinderella' review \u2014 a riot of London theatre", '/reviews/cinderella-review']), [palladium.id, lyric.id]);
  assert.deepEqual(keptIds([lyric], ["'Cinderella' review \u2014 better than any in the West End", '/reviews/x']), [lyric.id]);
  // an unrelated show in the same item is kept: a double review names both titles
  const nut = lt('nutcracker-west-end-2026', 'Nutcracker', { venue: 'London Coliseum' });
  assert.deepEqual(keptIds([palladium, lyric, nut], ["Nutcracker and the Palladium Cinderella review", '/reviews/x']), [palladium.id, nut.id]);
});

test('a playwright in the headline is not a house (Hay Fever at Wyndham\u2019s vs an earlier run at the No\u00ebl Coward)', () => {
  const now = lt('hay-fever-west-end-2026', 'Hay Fever', { venue: "Wyndham's Theatre" });
  const then = lt('hay-fever-west-end-2012', 'Hay Fever', { venue: 'No\u00ebl Coward Theatre' });
  assert.deepEqual(keptIds([now, then], ['', '/reviews/hay-fever-review-christine-baranski-richard-e-grant-noel-coward']), [now.id, then.id]);
});

test('an item naming both houses settles nothing', () => {
  assert.deepEqual(keptIds([palladium, lyric], ["'Cinderella' review \u2014 Hammersmith outdoes the Palladium", '/reviews/x']), [palladium.id, lyric.id]);
});

test('ordinary words and URL sections are not houses (ship-check repros)', () => {
  const at = (id, venue) => lt(`hamlet-${id}-west-end-2026`, 'Hamlet', { venue });
  const [bridge, pinter, globe, court, southwark] = [at('a', 'Bridge Theatre'), at('b', 'Harold Pinter Theatre'), at('c', "Shakespeare's Globe"), at('d', 'Royal Court Theatre'), at('e', 'Southwark Playhouse Borough')];
  const both = (a, b, h, slug = '/reviews/hamlet-review') => assert.deepEqual(keptIds([a, b], [h, slug]), [a.id, b.id], h || slug);
  both(bridge, pinter, 'Hamlet review: a bridge between grief and madness');
  both(globe, pinter, 'Hamlet review: a production to tour the globe');
  both(court, pinter, 'Hamlet review: a court of schemers');
  both(southwark, pinter, 'Hamlet review', '/area/southwark/reviews/hamlet');
  const lyricHamlet = at('f', 'Lyric Hammersmith Theatre');
  both(lyricHamlet, pinter, 'Hamlet review', '/area/hammersmith/reviews/hamlet');
});

test('a full house name outranks the one-word rule: a third production named in the slug drops both', () => {
  const stratford = lt('cinderella-stratford-off-west-end-2026', 'Cinderella', { venue: 'Theatre Royal Stratford East' });
  const kept = preferNamedVenue([palladium, lyric], 'Cinderella review: Palladium glamour', '/reviews/cinderella-theatre-royal-stratford-east', { allShows: [...cinderellas, stratford] });
  assert.deepEqual(kept, []);
});

test('only a same-titled rival is dropped: a double review keeps the longer-titled Cinderella', () => {
  const bourne = cinderellas[3];
  assert.deepEqual(keptIds([palladium, lyric, bourne], ["Matthew Bourne's Cinderella and the Palladium Cinderella: festive double review", '/reviews/x']), [palladium.id, bourne.id]);
});

test('a generic house word does not count as naming the rival house, singular or plural', () => {
  const arts = lt('cinderella-arts-off-west-end-2026', 'Cinderella', { venue: 'Arts Theatre' });
  assert.deepEqual(keptIds([palladium, arts], ["'Cinderella' review \u2014 the arts of panto at their best, a Palladium treat", '/reviews/x']), [palladium.id]);
});
