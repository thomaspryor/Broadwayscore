// BRO-8126: the first pass kept missing BroadwayWorld's London reviews of Off-West End shows (Ceilidh The Musical,
// Speculations, Goblin, Nine Night, Matthew Bourne's Cinderella); the audit-aggregator-gap sweep found each later.
// Cause: outlet-listing-poller skipped broadwayworld outright (SKIP_OUTLETS), so only the per-show opening-night
// poller read BWW's /westend/ listing, and that poller picks shows and backs off by shows.json openingDate, which
// for these shows was null or the first preview until reviews landed. The listing poller's opening window already
// handles undated and placeholder dates (BRO-7401/7471), so BWW London is now one of its listing outlets.
// All on the real code: outlet selection, the listing parse + URL filter, the London-only pool and the matcher.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ow = require('../../scripts/lib/outlet-opening-window.js');
const poller = require('../../scripts/outlet-listing-poller.js');
const { extractListingUrls, findMatchingShows } = require('../../scripts/lib/outlet-listing-helpers.js');

// shows.json as it stood during each first pass (broadway-scorecard-data history).
const nineNight = { id: 'nine-night-off-west-end-2026', title: 'Nine Night', venue: 'Kiln Theatre', category: 'off-west-end', status: 'open', openingDate: '2026-11-12', previewsStartDate: '2026-11-12' };
const goblin = { id: 'goblin-off-west-end-2026', title: 'Goblin', venue: 'Park Theatre', category: 'off-west-end', status: 'previews', openingDate: null, previewsStartDate: '2026-11-17' };
const cinderella = { id: 'matthew-bournes-cinderella-off-west-end-2026', title: "Matthew Bourne's Cinderella", venue: "Sadler's Wells Theatre", category: 'off-west-end', status: 'open', openingDate: '2026-12-01', previewsStartDate: '2026-12-01' };
const NOW_NINE_NIGHT = Date.parse('2026-11-23T08:00:00Z'); // sweep filed it 11-23 14:44
const NOW_GOBLIN = Date.parse('2026-11-20T01:00:00Z'); // sweep filed it 11-20 04:10
const NOW_CINDERELLA = Date.parse('2026-12-11T06:00:00Z'); // sweep filed it 12-11 11:06

// Anchor markup copied from https://www.broadwayworld.com/westend/local-reviews/ (2026-12-19).
const LISTING = `
<h2><a class="title-14" href="https://www.broadwayworld.com/westend/article/Review-MATTHEW-BOURNES-CINDERELLA-Sadlers-Wells-Theatre-20261210">Review: MATTHEW BOURNE&#039;S CINDERELLA, Sadler&#039;s Wells Theatre</a></h2>
<h2><a href="https://www.broadwayworld.com/westend/article/Review-NINE-NIGHT-Kiln-Theatre-20261122">Review: NINE NIGHT, Kiln Theatre</a></h2>
<h2><a href="https://www.broadwayworld.com/westend/article/Review-GOBLIN-Park-Theatre-20261119">Review: GOBLIN, Park Theatre</a></h2>
<h2><a href="https://www.broadwayworld.com/westend/article/Review-Roundup-ONE-DAY-THE-MUSICAL-Lands-In-The-West-End-20261211">Review Roundup: ONE DAY THE MUSICAL Lands In The West End</a></h2>
<h2><a href="https://www.broadwayworld.com/westend/article/Photos-First-Look-at-PETER-PAN-20261201">Photos: First Look at PETER PAN</a></h2>
<h2><a href="https://www.broadwayworld.com/article/Review-Roundup-SOMETHING-Opens-on-Broadway-20261201">US roundup</a></h2>`;

const cfg = () => poller.OUTLET_STRATEGY_CONFIG.broadwayworld;
const listingItems = () => extractListingUrls(LISTING, 'broadwayworld.com').filter((i) => cfg().urlFilter.test(i.url));
const matchFor = (show, others, now) => {
  const pool = poller.scopeToOutletMarkets([show, ...others], cfg());
  return listingItems().filter((i) => findMatchingShows(i.headline, new URL(i.url).pathname, pool, '', { nowMs: now }).some((s) => s.id === show.id)).map((i) => i.url);
};

// Past London shows BWW reviewed, so the outlet qualifies for London window runs.
const pastLondon = [1, 2, 3].map((i) => ({ id: `owe-past-${i}`, category: 'off-west-end', status: 'open', openingDate: `2026-10-0${i}`, previewsStartDate: `2026-09-2${i}` }));
const pastReviews = pastLondon.map((s) => ({ outletId: 'broadwayworld', showId: s.id }));

function windowOutlets(windowShow, now) {
  const allShows = [windowShow, ...pastLondon];
  const windowShows = ow.selectWindowShows(allShows, now);
  return {
    windowShows: windowShows.map((s) => s.id),
    outlets: ow.windowRunOutlets({
      windowShows, lateShows: ow.selectLateWindowShows(allShows, now), allShows, allReviews: pastReviews,
      outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS, now,
    }).outlets,
  };
}

test('broadwayworld is no longer skipped, and its listing is a London-only opening-window listing outlet', () => {
  assert.ok(!poller.SKIP_OUTLETS.has('broadwayworld'), 'SKIP_OUTLETS must not hide BWW London from the listing poller');
  assert.ok(cfg(), 'OUTLET_STRATEGY_CONFIG.broadwayworld must exist');
  assert.equal(cfg().strategy, 'listing-html');
  assert.equal(cfg().url, 'https://www.broadwayworld.com/westend/local-reviews/');
  assert.deepEqual([...cfg().markets].sort(), ['off-west-end', 'west-end']);
  assert.equal(ow.windowStrategyFor('broadwayworld', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG), 'listing-html');
});

for (const [show, now] of [[nineNight, NOW_NINE_NIGHT], [goblin, NOW_GOBLIN], [cinderella, NOW_CINDERELLA]]) {
  test(`${show.title}: the opening-window run polls BWW London while the show is in its window`, () => {
    const r = windowOutlets(show, now);
    assert.ok(r.windowShows.includes(show.id), `${show.id} must be in the window (undated/placeholder openingDate): ${r.windowShows}`);
    assert.ok(r.outlets.includes('broadwayworld'), `window outlets: ${r.outlets.join(',')}`);
  });
}

test('the listing keeps individual London reviews and drops roundups, photos and US articles', () => {
  assert.deepEqual(listingItems().map((i) => new URL(i.url).pathname), [
    '/westend/article/Review-MATTHEW-BOURNES-CINDERELLA-Sadlers-Wells-Theatre-20261210',
    '/westend/article/Review-NINE-NIGHT-Kiln-Theatre-20261122',
    '/westend/article/Review-GOBLIN-Park-Theatre-20261119',
  ]);
});

test('each missed review matches its show from the listing', () => {
  assert.deepEqual(matchFor(nineNight, [goblin, cinderella], NOW_NINE_NIGHT), ['https://www.broadwayworld.com/westend/article/Review-NINE-NIGHT-Kiln-Theatre-20261122']);
  assert.deepEqual(matchFor(goblin, [nineNight, cinderella], NOW_GOBLIN), ['https://www.broadwayworld.com/westend/article/Review-GOBLIN-Park-Theatre-20261119']);
  assert.deepEqual(matchFor(cinderella, [nineNight, goblin], NOW_CINDERELLA), ['https://www.broadwayworld.com/westend/article/Review-MATTHEW-BOURNES-CINDERELLA-Sadlers-Wells-Theatre-20261210']);
});

test('a same-title Broadway show is never in the BWW London pool', () => {
  const bwayGoblin = { ...goblin, id: 'goblin-2026', category: 'broadway', venue: 'Some Broadway House' };
  assert.deepEqual(poller.scopeToOutletMarkets([goblin, bwayGoblin], cfg()).map((s) => s.id), [goblin.id]);
  // configs without `markets` keep their whole pool
  assert.equal(poller.scopeToOutletMarkets([goblin, bwayGoblin], poller.OUTLET_STRATEGY_CONFIG.thestage).length, 2);
});

test('a company-prefixed title further into the headline is another production (Nutcracker at LAMDA vs our Coliseum Nutcracker)', () => {
  const { headlineLeadsWithTitle } = require('../../scripts/lib/outlet-listing-helpers.js');
  assert.equal(cfg().headlineLeadsWithTitle, true, 'the BWW config must opt into the title-lead veto');
  const nutcracker = { id: 'nutcracker-west-end-2026', title: 'Nutcracker', venue: 'London Coliseum', category: 'west-end' };
  assert.equal(headlineLeadsWithTitle(nutcracker, 'Review: NEW ENGLISH BALLET THEATRE THE NUTCRACKER, LAMDA'), false);
  for (const [title, headline] of [
    ['Nine Night', 'Review: NINE NIGHT, Kiln Theatre'],
    ['Ceilidh The Musical', 'Review: CEILIDH, Shoreditch Town Hall'],
    ["Matthew Bourne's Cinderella", "3 Review: MATTHEW BOURNE&#039;S CINDERELLA, Sadler&#039;s Wells Theatre"],
    ['The Choir of Man', 'Review: THE CHOIR OF MAN, The Arts At Marble Arch'],
    ['Electra / Persona', 'Review: ELECTRAPERSONA, National Theatre'],
    ['23.5 Hours', 'Review: 235 HOURS, Park Theatre'],
    ['Titanique', 'Review: TITANQUE, Criterion Theatre'],
    ['Iphigenie en Tauride - English National Opera', 'Review: IPHIGNIE EN TAURIDE, London Coliseum'],
    ['The Lives of Others', 'Review: THE LIVES OF OTHERS Starring Keira Knightly, Stephen Dillane, Luke Thompson'],
  ]) assert.equal(headlineLeadsWithTitle({ title }, headline), true, `${title} / ${headline}`);
  // a headline not in BWW's "Review: <TITLE>" form never vetoes
  assert.equal(headlineLeadsWithTitle(nutcracker, 'New English Ballet Theatre: The Nutcracker at LAMDA'), true);
});

test('BWW London is a late publisher: The Lives of Others (West End, press night 10-29) is still matched on 11-02', () => {
  const lives = { id: 'the-lives-of-others-west-end-2026', title: 'The Lives of Others', venue: 'Duke of York\'s Theatre', category: 'west-end', status: 'open', openingDate: '2026-10-29', previewsStartDate: '2026-10-14' };
  const now = Date.parse('2026-11-02T08:00:00Z'); // the sweep filed BWW's review 11-02 12:00
  assert.ok(!ow.selectWindowShows([lives], now).length, 'past the 3-day West End window');
  const pool = ow.poolForOutlet('broadwayworld', ow.selectWindowShows([lives], now), ow.selectLateWindowShows([lives], now), now);
  assert.deepEqual(pool.map((s) => s.id), [lives.id]);
  const r = windowOutlets(lives, now);
  assert.ok(r.outlets.includes('broadwayworld'), `window outlets: ${r.outlets.join(',')}`);
});

// Reviewer finding (BRO-8126): the matching loop's safeguards must be wired in, not just exist as helpers.
test('titleLeadVetoes drops the Nutcracker/LAMDA item for BWW only, through the function the poller calls', () => {
  const { titleLeadVetoes } = require('../../scripts/lib/outlet-listing-helpers.js');
  const nutcracker = { id: 'nutcracker-west-end-2026', title: 'Nutcracker', venue: 'London Coliseum', category: 'west-end' };
  const lamda = 'Review: NEW ENGLISH BALLET THEATRE THE NUTCRACKER, LAMDA';
  assert.equal(titleLeadVetoes(cfg(), nutcracker, lamda), true);
  assert.equal(titleLeadVetoes({}, nutcracker, lamda), false, 'outlets that do not opt in are never vetoed');
  assert.equal(titleLeadVetoes(cfg(), { title: 'Nine Night' }, 'Review: NINE NIGHT, Kiln Theatre'), false);
});

test('the poller loop wires in the London pool scoping and the title-lead veto', () => {
  const src = require('node:fs').readFileSync(require.resolve('../../scripts/outlet-listing-poller.js'), 'utf8');
  assert.match(src, /const showPool = scopeToOutletMarkets\(viaCensus \? censusShows/, 'per-item pool must be market-scoped');
  assert.match(src, /if \(titleLeadVetoes\(outletCfg, show, headline\)\)/, 'matched shows must pass the title-lead veto');
});
