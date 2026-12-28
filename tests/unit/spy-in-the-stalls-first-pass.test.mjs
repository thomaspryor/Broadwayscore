// BRO-8820: the first pass kept missing The Spy in the Stalls reviews (Speculations, A Homo Alone 2, Jack and The Beanstalk).
// Its RSS feed holds only the 2 newest posts, so reviews fell off before the run read them. Read the posts API instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const ow = require('../../scripts/lib/outlet-opening-window.js');
const poller = require('../../scripts/outlet-listing-poller.js');

test('Spy in the Stalls is a page-confirmed wp-api window feed, not the 2-item RSS', () => {
  const cfg = poller.WP_API_CONFIG['the-spy-in-the-stalls'];
  assert.ok(cfg, 'needs a WP_API_CONFIG entry');
  assert.match(cfg.params, /per_page=100/);
  assert.equal(cfg.pageConfirmAll, true);
  assert.equal(cfg.keepCensus, true);
  for (const u of ['https://thespyinthestalls.com/2026/11/speculations/', 'https://thespyinthestalls.com/2026/12/jack-and-the-beanstalk/'])
    assert.ok(cfg.urlFilter.test(u), u);
  assert.ok(!cfg.urlFilter.test('https://thespyinthestalls.com/about/'));
  assert.equal(ow.windowStrategyFor('the-spy-in-the-stalls', poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG), 'wp-api');
});

test('an Off-West End opening selects the-spy-in-the-stalls for the window run', () => {
  const NOW = Date.parse('2026-12-04T09:00:00Z');
  const day = (n) => new Date(NOW - n * 86400000).toISOString().slice(0, 10);
  const show = { id: 'jack-and-the-beanstalk-off-west-end-2026', category: 'off-west-end', openingDate: day(1), status: 'open' };
  const past = [1, 2].map((i) => ({ id: `owe-${i}`, category: 'off-west-end', openingDate: day(20 * i), status: 'open' }));
  const reviews = past.map((s) => ({ outletId: 'the-spy-in-the-stalls', showId: s.id }));
  const sel = ow.selectWindowOutlets({
    windowShows: [show], allShows: [show, ...past], allReviews: reviews,
    outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS, now: NOW,
  });
  assert.ok(sel.outlets.includes('the-spy-in-the-stalls'), sel.outlets.join(','));
});

// BRO-8820 (second pass): after the API switch two more were missed. Miss Bennet: Christmas at Pemberley was read but
// vetoed: its title.rendered glues the star span and the house to the title once tags are stripped bare
// ("...PEMBERLEY★★★★Park Theatre"), so "Park" never matched the show's venue. Little Voice was posted 5 days after a
// West End press night, past the 3-day window.
const helpers = require('../../scripts/lib/outlet-listing-helpers.js');
const MISS_BENNET = { id: 'miss-bennet-christmas-at-pemberley-off-west-end-2026', title: 'Miss Bennet: Christmas at Pemberley', venue: 'Park Theatre', category: 'off-west-end' };
const RENDERED = 'MISS BENNET: CHRISTMAS AT PEMBERLEY</br></br><span style="color: #ff9900;">\u2605\u2605\u2605\u2605</span style="color: #ff9900;"></br></br><font size=3>Park Theatre</font size=3>';

test('a WP title with block-tag separators keeps its words apart, and the venue veto keeps the show', () => {
  const [item] = helpers.parseWpApiPosts([{ link: 'https://thespyinthestalls.com/2026/12/miss-bennet-christmas-at-pemberley/', date: '2026-12-09T10:00:00', title: { rendered: RENDERED } }], new Date(0));
  assert.equal(item.headline, 'MISS BENNET: CHRISTMAS AT PEMBERLEY \u2605\u2605\u2605\u2605 Park Theatre');
  assert.equal(helpers.headlineNamesOtherHouse(MISS_BENNET, item.headline), false);
  assert.equal(helpers.preferNamedVenue([MISS_BENNET], item.headline, 'miss-bennet-christmas-at-pemberley').length, 1);
});

test('a star rating glued between title and house (stripped RSS title) is a word break for the veto', () => {
  assert.equal(helpers.headlineNamesOtherHouse(MISS_BENNET, 'MISS BENNET: CHRISTMAS AT PEMBERLEY\u2605\u2605\u2605\u2605Park Theatre'), false);
  // The veto still fires on a real other house.
  assert.equal(helpers.headlineNamesOtherHouse(MISS_BENNET, 'Miss Bennet: Christmas at Pemberley at Hackney Empire'), true);
});

test('a West End show stays in the Spy window 5 days after press night (Little Voice)', () => {
  const NOW = Date.parse('2026-12-15T12:00:00Z');
  const show = { id: 'the-rise-and-fall-of-little-voice-west-end-2026', category: 'west-end', openingDate: '2026-12-10', status: 'open' };
  const late = ow.selectLateWindowShows([show], NOW);
  const pool = ow.poolForOutlet('the-spy-in-the-stalls', ow.selectWindowShows([show], NOW), late, NOW);
  assert.ok(pool.some((s) => s.id === show.id), 'Little Voice must be in the Spy pool at +5d');
  // BRO-8125 made this general (FEED_LATE_DAYS): days 4-7 are page-checked on their own budget.
  assert.ok(ow.lateOnlyShowIds('the-spy-in-the-stalls', ow.selectWindowShows([show], NOW), pool, NOW).has(show.id));
});

// BRO-8820: past the veto, the page check still refused Miss Bennet. It has no credits on file, so only its venue can
// confirm it, and "Park Theatre" sits inside a running rival's house ("Troubadour Wembley Park Theatre", High School
// Musical), which voided the form whatever the page said. The item's own headline names Park Theatre and not Wembley.
const HSM = { id: 'high-school-musical-off-west-end-2026', title: 'High School Musical', venue: 'Troubadour Wembley Park Theatre', category: 'off-west-end', openingDate: '2026-11-01', status: 'open' };
const MB = { ...MISS_BENNET, openingDate: '2026-12-08', status: 'open', cast: [], creativeTeam: [] };
const PAGE = ' MISS BENNET: CHRISTMAS AT PEMBERLEY review. Park Theatre. Lauren Gunderson and Margot Melcon wrote it; at the Park Theatre until January. ';
const NOW_MB = Date.parse('2026-12-09T12:00:00Z');

test('a headline naming the exact house clears a longer rival house that contains it (Miss Bennet)', () => {
  const opts = { nowMs: NOW_MB, otherShows: [MB, HSM] };
  assert.equal(helpers.pageConfirmsShow(PAGE, MB, { ...opts, headline: 'MISS BENNET: CHRISTMAS AT PEMBERLEY \u2605\u2605\u2605\u2605 Park Theatre' }), true);
  assert.equal(helpers.pageConfirmsShow(PAGE, MB, { ...opts, headline: 'MISS BENNET: CHRISTMAS AT PEMBERLEY\u2605\u2605\u2605\u2605Park Theatre' }), true);
  // No house in the headline, or the longer house in it: still ambiguous.
  assert.equal(helpers.pageConfirmsShow(PAGE, MB, opts), false);
  assert.equal(helpers.pageConfirmsShow(PAGE, MB, { ...opts, headline: 'Miss Bennet at Wembley Park Theatre' }), false);
  // The page naming the rival still voids it.
  assert.equal(helpers.pageConfirmsShow(`${PAGE} Next door, High School Musical plays on. `, MB, { ...opts, headline: 'MISS BENNET: CHRISTMAS AT PEMBERLEY \u2605\u2605\u2605\u2605 Park Theatre' }), false);
});

test('the headline clears the rival only when it gives the house, and the page does not contradict it (ship-check)', () => {
  const opts = { nowMs: NOW_MB, otherShows: [MB, HSM] };
  const head = 'MISS BENNET: CHRISTMAS AT PEMBERLEY \u2605\u2605\u2605\u2605 Park Theatre';
  // The body naming a longer piece of the rival's house still voids.
  assert.equal(helpers.pageConfirmsShow(`${PAGE} It transfers to Wembley Park Theatre in spring. `, MB, { ...opts, headline: head }), false);
  // "<Title> at <House>" and a trailing house with punctuation both give the house.
  assert.equal(helpers.pageConfirmsShow(PAGE, MB, { ...opts, headline: 'Miss Bennet: Christmas at Pemberley at Park Theatre review' }), true);
  assert.equal(helpers.pageConfirmsShow(PAGE, MB, { ...opts, headline: 'Review: Miss Bennet: Christmas at Pemberley, Park Theatre.' }), true);
  // The house named in passing does not.
  assert.equal(helpers.pageConfirmsShow(PAGE, MB, { ...opts, headline: 'Miss Bennet review: Park Theatre favourite returns' }), false);
});

test('the Old Vic film review stays refused with a headline naming the Old Vic in passing (ship-check)', () => {
  const carol = { id: 'a-christmas-carol-west-end-2026', title: 'A Christmas Carol', venue: 'The Old Vic', openingDate: '2026-11-24', status: 'previews' };
  const lanny = { id: 'lanny-bristol-old-vic-regional-2026', title: 'Lanny', venue: 'Bristol Old Vic', openingDate: '2026-10-01', status: 'open' };
  const text = ' Ebenezer: A Christmas Carol is a horror-tinged film. Its star once played Scrooge at the Old Vic. ';
  assert.equal(helpers.pageConfirmsShow(text, carol, { otherShows: [carol, lanny], headline: 'Ebenezer: A Christmas Carol review \u2014 Old Vic star turns to horror' }), false);
});
