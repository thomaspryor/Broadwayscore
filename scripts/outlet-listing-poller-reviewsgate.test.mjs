/**
 * BRO-8610: reviewsgate had no listing strategy, so the first pass missed The Moth, Dogstar and
 * Relative Motion (all found days later by audit-aggregator-gap). Squarespace RSS lists every review.
 * Every known reviewsgate miss is replayed through the poller's whole filing decision (decideFiling + the real page check),
 * under the headline the feed really carries. The first version of this file used a tidied "The Moth by Paul Herzberg" and
 * passed while the live "The Mothby Paul HerzbergThe Finborough Theatre" still matched nothing.
 * Run: node --test scripts/outlet-listing-poller-reviewsgate.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const row = (id, title, venue, previewsStartDate, openingDate, closingDate, category = 'off-west-end') =>
  ({ id, title, venue, status: 'open', previewsStartDate, openingDate, closingDate, category, market: category === 'regional' ? 'regional' : 'west-end', cast: [], creativeTeam: [] });
const JANE_EYRE = row('jane-eyre-off-west-end-2026', 'Jane Eyre', 'Southwark Playhouse Elephant', '2026-09-08', '2026-09-14', '2026-10-24');
// Running at the Elephant while Relative Motion ("The Southwark Playhouse, The Little") was reviewed.
const ELEPHANT_RIVAL = row('elephant-rival-off-west-end-2026', 'Some Rival', 'Southwark Playhouse Elephant', '2026-11-02', '2026-11-06', '2026-12-05');
const MIDDLEMARCH = row('middlemarch-rsc-regional-2026', 'Middlemarch', 'Swan Theatre, Stratford-upon-Avon', null, '2026-10-29', '2027-01-16', 'regional');
const MIDDLEMARCH_ITEM = {
  slug: 'middlemarch-george-elliot-adapted-nina-raine-rsc-rstruns-part-i-2hrs-33-mins-part-ii-2hrs-35-mins-plus-a-20-min-interval-until-saturday-16th-jan-2027-review-by-roderick-dungate',
  headline: 'Middlemarch, George Elliot, adapted Nina Raine, RSC, RSTRuns: Part I 2hrs 33 mins, Part II 2hrs 35 mins plus a 20 min interval | Until Saturday 16th Jan 2027 ⭐️⭐️⭐️⭐️⭐️  Review by Roderick Dungate',
  body: 'Middlemarch George Elliot, adapted Nina Raine RSC, RST Runs: Part I 2hrs 33 mins', posted: '2026-12-04T12:36:00Z', daily: true };
// Headlines, slugs and post times are the live feed's. `daily`: regional shows are read by the daily run only.
const CASES = [
  { show: row('the-moth-off-west-end-2026', 'The Moth', 'Finborough Theatre', '2026-10-27', '2026-10-29', '2026-11-21'), fromFeed: 'the-mothby-paul-herzberg',
    body: 'The Moth by Paul Herzberg The Finborough Theatre, 118 Finborough Road', posted: '2026-10-30T13:33:00Z' },
  { show: row('dogstar-off-west-end-2026', 'Dogstar', 'Hampstead Theatre', '2026-10-30', '2026-11-09', '2026-12-05'), fromFeed: '/dogstar-by-daisy-hall', posted: '2026-11-09T13:16:00Z' },
  { show: row('relative-motion-off-west-end-2026', 'Relative Motion', 'Southwark Playhouse', '2026-11-11', '2026-11-17', '2026-12-05'), rivals: [ELEPHANT_RIVAL], fromFeed: '/relative-motion-by-stephanie-greenwood', posted: '2026-11-17T13:44:00Z' },
  { show: MIDDLEMARCH, ...MIDDLEMARCH_ITEM },
  // The row as it stood when the review went up, before the venue was corrected.
  { show: { ...MIDDLEMARCH, venue: 'Royal Shakespeare Theatre, Stratford-upon-Avon' }, ...MIDDLEMARCH_ITEM },
  // Same outlet, late but not in the detector's list: refused by today's page check when replayed (2026-12-31).
  { show: row('dog-mom-off-west-end-2026', 'Dog Mom', 'Southwark Playhouse', '2026-10-14', '2026-10-16', '2026-11-07'), rivals: [JANE_EYRE],
    slug: 'dog-mom-by-tate-elizabeth-hanyok-southwark-playhouse-the-little-until-07-november-2026nbsp-review-by-william-russell',
    headline: 'Dog Mom by Tate Elizabeth Hanyok, Southwark Playhouse,  The Little | until 07 November 2026.  ⭐⭐  Review by William Russell', posted: '2026-10-16T12:00:00Z' },
  { show: row('angels-bone-west-end-2026', "Angel's Bone", 'London Coliseum', '2026-10-16', '2026-10-16', '2026-10-31', 'west-end'),
    slug: 'angels-bone-by-du-yin-amp-royce-vavrek-english-national-opera-the-coliseum-london-wc2-26-oct-2026-review-by-clare-colvin',
    headline: 'Angel’s Bone by Du Yun & Royce Vavrek, English National Opera, The Coliseum, London WC2 | 26 Oct 2026.  ⭐⭐⭐ Review by Clare Colvin', posted: '2026-10-16T14:00:00Z' },
  // Opened 18 days before the review: past the opening window, so the daily run's.
  { show: row('fire-fire-off-west-end-2026', 'Fire Fire', 'Arcola Theatre', '2026-09-09', '2026-09-11', '2026-10-03'), daily: true,
    slug: 'fire-fireby-john-webber-the-arcola-studio-24-ashwin-street-london-e8-until-1-october-2026-and-then-on-tour-review-by-william-russell',
    headline: 'Fire Fireby John Webber, The Arcola Studio, 24 Ashwin Street, London E8 | until 1 October 2026 and then on tour.  ⭐⭐  Review by William Russell',
    body: 'Fire Fire by John Webber The Arcola Studio, 24 Ashwin Street', posted: '2026-09-29T12:00:00Z' },
];

// eslint-disable-next-line react-hooks/rules-of-hooks -- not a React hook
process.on('exit', require('./lib/shows-json-fixture.js').useShowsFixture([...CASES.map((c) => c.show), JANE_EYRE]));
const poller = require('./outlet-listing-poller.js');
const ow = require('./lib/outlet-opening-window.js');
const { parseRssFeed, pageNamesTitle } = require('./lib/outlet-listing-helpers');
const { decideFiling, applyHeadlineAliases } = require('./lib/outlet-item-filing.js');

const cfg = poller.OUTLET_STRATEGY_CONFIG.reviewsgate;
const feed = poller.applyRssFilters(parseRssFeed(fs.readFileSync(new URL('./fixtures/reviewsgate-feed.xml', import.meta.url), 'utf8'), new Date('2026-01-01')), cfg || {});

function itemOf(c) {
  if (!c.fromFeed) return { url: `https://www.reviewsgate.co.uk/all-reviews/${c.slug}`, headline: c.headline, publishDate: c.posted.slice(0, 10), description: '' };
  const item = feed.find((i) => i.url.includes(c.fromFeed));
  assert.ok(item, `${c.fromFeed} not in the feed fixture`);
  return { ...item, publishDate: c.posted.slice(0, 10) }; // the fixture's dates are approximate
}

async function filedTo(c, win, { body, rivals, ...over } = {}) {
  const item = { ...itemOf(c), ...over };
  const now = Date.parse(c.posted) + 3600e3;
  const allShows = [c.show, ...(rivals || c.rivals || [])];
  const activeShows = win ? ow.selectWindowShows(allShows, now) : allShows;
  const html = `<html><head><title>${item.headline} — ReviewsGate</title></head><body><h1>${item.headline}</h1><p>${body ?? c.body ?? ''}</p><p>${'The company plays it with real conviction. '.repeat(30)}</p></body></html>`;
  const { matchedShows } = await decideFiling(item, {
    outletId: 'reviewsgate', outletCfg: cfg, win, activeShows, feedPool: activeShows, lateShows: win ? ow.selectLateWindowShows(allShows, now) : [],
    liveShows: allShows, allShows, now, log: () => {},
    confirm: (url, candidates, { lateOnly, ...o }) => poller.confirmOnPage(url, candidates,
      { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }, { ...o, fetcher: async () => html }),
  });
  return matchedShows.map((s) => s.id);
}

test('reviewsgate has an rss listing strategy on the .co.uk Squarespace feed', () => {
  assert.ok(cfg, 'reviewsgate missing from OUTLET_STRATEGY_CONFIG');
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /reviewsgate\.co\.uk\/all-reviews\?format=rss/);
  assert.equal(cfg.pageConfirmAll, true, 'mixed feed + venue addresses (Swiss Cottage) need page confirmation');
  assert.equal(poller.SKIP_OUTLETS.has('reviewsgate'), false);
});

for (const c of CASES) {
  for (const win of c.daily ? [false] : [true, false]) {
    test(`${c.show.title} (${c.show.venue}): the ${win ? 'opening-window' : 'daily'} run files ReviewsGate's review`, async () => {
      assert.deepEqual(await filedTo(c, win), [c.show.id]);
    });
  }
}

test('the same titles at another house are still not filed', async () => {
  const by = (id) => CASES.find((c) => c.show.id.startsWith(id));
  for (const [c, headline, body = headline] of [
    [by('the-moth'), 'The Mothby Paul HerzbergThe Crescent Theatre, Birmingham | until 21 November 2026.  ⭐⭐⭐⭐  Review by William Russell',
      'The Moth by Paul Herzberg The Crescent Theatre, Birmingham'],
    [by('middlemarch'), 'Middlemarch, George Elliot, adapted Nina Raine, The Barbican Theatre, London | until 16 Jan 2027 ⭐⭐⭐⭐  Review by Roderick Dungate'],
    [by('dog-mom'), 'Dog Mom by Tate Elizabeth Hanyok, Southwark Playhouse Elephant, London | until 07 November 2026.  ⭐⭐  Review by William Russell'],
    [by('angels'), 'Angel’s Bone by Du Yun & Royce Vavrek, The Lowry, Salford | 26 Oct 2026.  ⭐⭐⭐ Review by Clare Colvin'],
    [by('fire'), 'Fire Fireby John Webber, The Studio, Theatre Royal Winchester | until 1 October 2026.  ⭐⭐  Review by William Russell',
      'Fire Fire by John Webber The Studio, Theatre Royal Winchester'],
  ]) {
    assert.deepEqual(await filedTo(c, false, { headline, body, url: 'https://www.reviewsgate.co.uk/all-reviews/x' }), [], headline);
    // The house refuses it, not an unreadable title: the page names the show.
    assert.ok(pageNamesTitle(body, c.show), `body does not name ${c.show.title}`);
  }
});

test('a comma-separated house counts only when what follows is its stage, its street or London, never another town', () => {
  const { pageConfirmsShow } = require('./lib/outlet-listing-helpers');
  const ok = (venue, rivalVenue, headline) => pageConfirmsShow(headline, row('annie-2026', 'Annie', venue, '2026-10-01', '2026-10-01', '2026-10-31'),
    { nowMs: Date.parse('2026-10-05'), otherShows: [row('r-2026', 'Some Rival', rivalVenue, '2026-10-01', '2026-10-01', '2026-10-31')], headline });
  for (const [venue, rival, tail, want] of [
    ['Park Theatre', 'Troubadour Wembley Park Theatre', 'Park Theatre, Birmingham', false],
    ['Theatre Royal', 'Theatre Royal Drury Lane', 'Theatre Royal, Bath', false],
    ['New Theatre', 'New Theatre Oxford', 'New Theatre, Cardiff', false],
    ['Park Theatre', 'Troubadour Wembley Park Theatre', 'Park Theatre, Studio 1, Birmingham', false],
    ['Park Theatre', 'Troubadour Wembley Park Theatre', 'Park Theatre, 13 Clifton Terrace, Birmingham', false],
    ['Park Theatre', 'Troubadour Wembley Park Theatre', 'Park Theatre, 13 Clifton Terrace, London N4', true],
    ['Southwark Playhouse', 'Southwark Playhouse Elephant', 'Southwark Playhouse, The Little', true],
    ['Park Theatre', 'Troubadour Wembley Park Theatre', 'Park Theatre', true],
  ]) assert.equal(ok(venue, rival, `Annie by A Writer, ${tail} | until 10 Oct 2026. Review by B Critic`), want, tail);
});

test('un-gluing keeps the whole headline, so a title that ends in "by" still matches', () => {
  const fix = (h) => applyHeadlineAliases(h, cfg);
  assert.equal(fix('The Mothby Paul HerzbergThe Finborough Theatre'), 'The Moth | The Mothby Paul HerzbergThe Finborough Theatre');
  for (const title of ['MJ', 'Assassins (Revisited)', 'Mr. and Mrs.', '“Moth”', '‘Moth’', 'Oh! What a Day!', '1984']) {
    assert.equal(fix(`${title}by Paul Herzberg, Park Theatre`), `${title} | ${title}by Paul Herzberg, Park Theatre`);
  }
  // An apostrophe, "Mc" or initials inside the title is not where the lines were joined.
  for (const title of ['A Moon for O’Neill', 'McQueen', 'A.J.']) {
    assert.equal(fix(`${title}by Paul Herzberg, Park Theatre`), `${title} | ${title}by Paul Herzberg, Park Theatre`);
  }
  assert.ok(fix('Whitby Rose by A Writer, Park Theatre').endsWith('Whitby Rose by A Writer, Park Theatre'));
  assert.equal(fix('Dogstar by Daisy Hall, Hampstead Theatre Downstairs'), 'Dogstar by Daisy Hall, Hampstead Theatre Downstairs');
});
