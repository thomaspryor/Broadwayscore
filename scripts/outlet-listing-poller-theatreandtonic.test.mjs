/**
 * BRO-8216: theatreandtonic had no listing strategy, so the first pass relied on SERP and
 * missed Desire Under the Elms, Eurotrash and A Homo Alone 2 (all found days later by
 * audit-aggregator-gap). Its Squarespace blog RSS lists every review. The fixture is a trimmed
 * live copy of https://theatreandtonic.co.uk/blog?format=rss (2026-11-22).
 *
 * The class recurred after that fix (2026-11-25 .. 12-03 openings), for two reasons tested below:
 *  - "Are You Even Indian? at Riverside Studios Review" has a slug without "review", so the
 *    urlFilter dropped it: the filter now reads the headline OR the slug.
 *  - Jack and the Beanstalk (Hackney Empire): Theatre & Tonic's Nottingham, Colchester and Greenwich
 *    panto reviews matched our Hackney show by title and overwrote its one theatreandtonic slot in the
 *    same window run that had just filed the Hackney review (runs 47356733139, 47406937408). The fixture
 *    theatreandtonic-blog-feed-2026-12.xml is a trimmed live copy of the feed (2026-12-08).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// No live data: every show row the tests use is declared inline (live-data-lane gate).
process.on('exit', require('./lib/shows-json-fixture.js').useShowsFixture([]));
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed, findMatchingShows, preferNamedVenue, headlineNamesOtherHouse } = require('./lib/outlet-listing-helpers');

const cfg = poller.OUTLET_STRATEGY_CONFIG.theatreandtonic;
const feed = (name) => parseRssFeed(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'), new Date('2026-01-01'));

test('theatreandtonic has an rss listing strategy on the Squarespace blog feed', () => {
  assert.ok(cfg, 'theatreandtonic missing from OUTLET_STRATEGY_CONFIG');
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /theatreandtonic\.co\.uk\/blog\?format=rss$/);
  assert.equal(poller.SKIP_OUTLETS.has('theatreandtonic'), false);
});

test('feed fixture yields the three missed Off-West End reviews and drops non-reviews', () => {
  assert.ok(cfg, 'theatreandtonic missing from OUTLET_STRATEGY_CONFIG');
  const urls = poller.applyRssFilters(feed('theatreandtonic-blog-feed.xml'), cfg).map((i) => i.url);
  for (const slug of ['desire-under-the-elms-at-almeida-theatre-review', 'eurotrash-at-the-young-vic-review', 'a-homo-alone-2-at-the-other-palace-review']) {
    assert.ok(urls.some((u) => u.endsWith('/blog/' + slug)), slug);
  }
  assert.ok(!urls.some((u) => u.includes('chloe-keneally')), 'interview must be filtered out');
});

test('a review whose slug lacks "review" passes the filter on its headline', () => {
  const urls = poller.applyRssFilters(feed('theatreandtonic-blog-feed-2026-12.xml'), cfg).map((i) => i.url);
  assert.ok(urls.includes('https://theatreandtonic.co.uk/blog/are-you-even-indian-at-riverside-studios'), urls.join('\n'));
});

// Show rows as shows.json had them in the window (2026-12-04).
const hackney = { id: 'jack-and-the-beanstalk-off-west-end-2026', title: 'Jack and The Beanstalk', venue: 'Hackney Empire', category: 'off-west-end', market: 'west-end', status: 'open', openingDate: '2026-12-03', previewsStartDate: '2026-11-21', closingDate: '2027-01-10', creativeTeam: [], cast: [] };
const pool = [hackney];
const kept = (item) => {
  const slug = new URL(item.url).pathname;
  return preferNamedVenue(findMatchingShows(item.headline, slug, pool, item.description, { publishDate: item.publishDate }), item.headline, slug, { allShows: pool, publishDate: item.publishDate }).map((s) => s.id);
};

test('other-production pantos at named houses do not match the Hackney Empire show; Hackney does', () => {
  const jacks = feed('theatreandtonic-blog-feed-2026-12.xml').filter((i) => /\/blog\/jack-and-the-beanstalk/.test(i.url));
  assert.equal(jacks.length, 4, jacks.map((i) => i.url).join('\n'));
  for (const item of jacks) {
    const want = /hackney-empire/.test(item.url) ? [hackney.id] : [];
    assert.deepEqual(kept(item), want, item.headline);
  }
});

test('own-house headlines written differently from shows.json still match', () => {
  const cases = [
    [{ title: 'Robin Hood and the Merry Mandem', venue: 'Theatre Royal Stratford East' }, 'Robin Hood and the Merry Mandem at Stratford East Theatre Review'],
    [{ title: 'A Homo Alone 2: Yikes, We Did It Again!', venue: 'The Other Palace - Studio' }, 'A Homo Alone 2 at The Other Palace Studio Review'],
    [{ title: 'Eurotrash', venue: 'Young Vic (Main House)' }, 'Eurotrash at The Young Vic Review'],
    [{ title: 'Girls', venue: 'The Maria Theatre' }, 'Girls at Young Vic Maria Theatre Review'],
    [{ title: 'Rent', venue: "Duke of York's Theatre", category: 'west-end' }, 'Rent at Tom Stoppard Theatre Review'],
    [{ title: 'War Horse', venue: 'National Theatre (Olivier)', category: 'west-end' }, 'War Horse at the Olivier Theatre Review'],
    [{ title: 'The Tempest', venue: "Shakespeare's Globe" }, "The Tempest at the Sam Wanamaker Playhouse at Shakespeare's Globe Review"],
    [{ title: 'The Little Match Girl', venue: "Wilton's Music Hall" }, 'The Little Match Girl at Wilton’s Music Hall, London Review'],
    [{ title: 'Lear', venue: 'The Yard Theatre' }, 'Lear at The Yard Review'],
    [{ title: 'Cinderella', venue: 'London Palladium', category: 'west-end' }, 'Cinderella at the London Palladium Review'],
  ];
  for (const [s, h] of cases) assert.equal(headlineNamesOtherHouse({ category: 'off-west-end', ...s }, h), false, h);
});

test('cousins from the same feed: subtitled and "Rep" headlines naming another house', () => {
  const owe = (title, venue) => ({ title, venue, category: 'off-west-end' });
  assert.equal(headlineNamesOtherHouse({ ...owe('Cinderella', 'London Palladium'), category: 'west-end' }, 'Cinderella: A Fairytale at Bristol Old Vic Review'), true);
  assert.equal(headlineNamesOtherHouse(owe('Cinderella', 'Lyric Hammersmith Theatre'), 'Cinderella: An Immersive Panto Experience at East RIddlesden Hall, Keighley Review'), true);
  assert.equal(headlineNamesOtherHouse(owe('Peter Pan', 'Polka Theatre'), 'Peter Pan at Birmingham Rep Review'), true);
  assert.equal(headlineNamesOtherHouse(owe('Father Christmas', 'Lyric Hammersmith'), 'Father Christmas at Belgrade Theatre, Coventry Review'), true);
  // A roundup joining titles with "and" names no house.
  assert.equal(headlineNamesOtherHouse({ ...owe('Di and Viv and Rose', 'Vaudeville Theatre'), category: 'west-end' }, 'Di and Viv and Rose, Taken at Midnight and The Ruling Class theatre review'), false);
});

test('only London shows are checked: US headlines name the company as often as the building', () => {
  const us = { title: 'Anything Goes', venue: 'Ruth Page Center For Arts, Chicago, IL', category: 'regional' };
  assert.equal(headlineNamesOtherHouse(us, 'Review: Anything Goes at Porchlight Music Theatre'), false);
  const london = { title: 'Cinderella', venue: 'Lyric Hammersmith Theatre', category: 'off-west-end' };
  assert.equal(headlineNamesOtherHouse(london, 'Cinderella at Sheffield Lyceum Theatre Review'), true);
});

test('a transfer or tour keeps reviews headlined at its earlier houses; a "preview" headline is not a review', () => {
  const base = { id: 'ham', title: 'Hamlet', category: 'west-end', venue: "Wyndham's Theatre", market: 'west-end' };
  assert.equal(headlineNamesOtherHouse(base, 'Hamlet at Almeida Theatre Review'), true);
  const moved = { ...base, priorRuns: [{ venue: 'Almeida Theatre' }] };
  assert.equal(headlineNamesOtherHouse(moved, 'Hamlet at Almeida Theatre Review'), false);
  const touring = { ...base, tourLegs: [{ venue: 'Theatre Royal Brighton, Mayflower Southampton' }] };
  assert.equal(headlineNamesOtherHouse(touring, 'Hamlet at Theatre Royal Brighton Review'), false);
  assert.equal(cfg.titleOrUrlFilter.test('Hamlet Preview'), false);
  assert.equal(cfg.titleOrUrlFilter.test('Hamlet at Wyndhams Review'), true);
});
