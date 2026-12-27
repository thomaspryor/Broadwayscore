/**
 * BRO-10023: a UK tour is filed as `regional` at the first theatre it played, and every gate that
 * decides "is this review of the right production?" compared the review with that one theatre.
 * Two of the first 24 tour reviews were turned away: Everything Theatre's 5-star review of Girl
 * from the North Country at Wimbledon (filed at Dublin) and Theatre Weekly's Dear Evan Hansen
 * review, dropped because its opening lines said "tour".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 'dear-evan-hansen-2016', title: 'Dear Evan Hansen', slug: 'dear-evan-hansen', category: 'broadway', venue: 'Music Box Theatre', openingDate: '2016-12-04' }]));
process.env.TS_NODE_PROJECT = new URL('../../scripts/tsconfig.json', import.meta.url).pathname;
require('ts-node/register');
const { buildScoringInput } = require('../../scripts/llm-scoring/input-builder');
const { getMarketLabel, getRegionalPromptContext, isUkTourVenue } = require('../../scripts/lib/market-label');
const { adjudicationExpectation } = require('../../scripts/lib/adjudication-expectation');
const { buildVerificationPrompt } = require('../../scripts/lib/content-verifier');
const { isTourReviewExcerpt, tourContextForShow } = require('../../scripts/lib/excerpt-validation');
const { explainExclusion } = require('../../scripts/lib/review-guards');

const TOUR_VENUE = '3Olympia Theatre, Dublin (UK and Ireland Tour)';
const HOUSE = 'Leeds Playhouse, Leeds';
const show = (venue) => ({ id: 'x-uk-tour-regional-2024', title: 'Dear Evan Hansen', category: 'regional', venue, openingDate: '2024-09-17', closingDate: '2025-07-05' });
const text = `The touring production of Dear Evan Hansen arrives at the New Wimbledon Theatre this week. ${'The cast sings with warmth and the staging is clear and moving. '.repeat(30)}`;

test('only a "(UK Tour)" venue is a UK tour', () => {
  for (const v of [TOUR_VENUE, 'Curve, Leicester (UK Tour)']) assert.equal(isUkTourVenue(v), true);
  for (const v of [HOUSE, 'North American Tour', 'U.S. National Tour (Chicago, Nederlander Theatre)', null, undefined, [TOUR_VENUE]]) assert.equal(isUkTourVenue(v), false);
});

test('the scorer is told any stop counts, and is not told the show plays one theatre', () => {
  const context = (venue) => buildScoringInput({
    showId: 'x', showTitle: 'Girl from the North Country', category: 'regional', venue,
    outletId: 'everything-theatre', outlet: 'Everything Theatre', criticName: 'A Critic', publishDate: '2023-03-16', fullText: text,
  }).context;
  const tour = context(TOUR_VENUE);
  assert.match(tour, /Show: Girl from the North Country \(UK Tour\)/);
  assert.match(tour, /ANY stop/);
  assert.doesNotMatch(tour, /REGIONAL production/);
  const house = context(HOUSE);
  assert.match(house, /at Leeds Playhouse, Leeds \(Regional \(UK, outside London\)\)/);
  assert.match(house, /REGIONAL production/);
});

test('the wrong-production classifier and the adjudicator say the same', () => {
  assert.equal(getMarketLabel('regional', TOUR_VENUE), 'UK Tour');
  assert.match(getRegionalPromptContext(TOUR_VENUE), /ANY stop.*IS a review of THIS production/s);
  assert.doesNotMatch(getRegionalPromptContext(HOUSE), /ANY stop/);
  assert.equal(adjudicationExpectation('regional', TOUR_VENUE).expectedType, 'UK tour');
  assert.doesNotMatch(adjudicationExpectation('regional', TOUR_VENUE).wrongTypes, /different regional venue/);
  assert.match(adjudicationExpectation('regional', HOUSE).wrongTypes, /different regional venue/);
});

test('the content verifier uses a UK tour profile, and a resident house keeps the regional one', () => {
  const prompt = (venue) => buildVerificationPrompt({ scrapedText: text, showTitle: 'X', outletName: 'Theatre Weekly', openingDate: '2024-09-17', venue, market: 'regional' }).prompt;
  assert.match(prompt(TOUR_VENUE), /\*\*UK tour\*\* productions/);
  assert.match(prompt(TOUR_VENUE), /is NOT by itself evidence of wrong production, because the tour plays many/);
  assert.doesNotMatch(prompt(TOUR_VENUE), /different theater than the named regional venue/);
  assert.match(prompt(HOUSE), /different theater than the named regional venue/);
});

test('the word "tour" in the opening lines does not drop a UK tour\'s own review', () => {
  assert.equal(isTourReviewExcerpt(text.slice(0, 600), tourContextForShow(show(TOUR_VENUE))).isTourReview, false);
  assert.equal(tourContextForShow(show(HOUSE)).tourWordingExpected, false);
  const review = { outletId: 'theatre-weekly', url: 'https://example.com/review', publishDate: '2025-03-26', fullText: text, contentTier: 'complete', textFetchedAt: '2026-12-27T03:05:57Z' };
  assert.equal(explainExclusion(review, show(TOUR_VENUE)), null);
});

const TOUR = { id: 'x-uk-tour-regional-2024', title: 'Mean Girls', category: 'regional', market: 'regional', venue: 'Opera House, Manchester (UK and Ireland Tour)', openingDate: '2024-02-01' };
const RESIDENT = { ...TOUR, venue: 'Opera House, Manchester' };

test('the models that settle disputes are told another town is the same tour', () => {
  const { buildDisputePrompt } = require('../../scripts/lib/coverage-hole-settlement.js');
  const d = { fullText: 'A review.', url: 'https://example.co.uk/r' };
  assert.match(buildDisputePrompt(TOUR, d), /Another town on this tour is THIS production/);
  assert.doesNotMatch(buildDisputePrompt(TOUR, d), /another city/);
  assert.match(buildDisputePrompt(RESIDENT, d), /another city/);
});

test('the weekly search follows the tour, not its first town', () => {
  const { buildDiscoveryQuery, buildDiscoveryDateRange, cityFromVenue } = require('../../scripts/lib/regional-serp-discovery.js');
  assert.equal(buildDiscoveryQuery(TOUR), '"Mean Girls" UK tour review');
  assert.equal(buildDiscoveryQuery(RESIDENT), '"Mean Girls" review Manchester');
  assert.equal(cityFromVenue(TOUR.venue), 'Manchester');
  const now = new Date('2026-06-01');
  assert.ok(buildDiscoveryDateRange(TOUR, now).dateMax > now, 'a tour two years in is still searched for new reviews');
  assert.ok(buildDiscoveryDateRange(RESIDENT, now).dateMax < now);
});

test('a later stop counts as this production; another country\'s tour does not', () => {
  const { passesProductionMatch } = require('../../scripts/lib/production-match-gate.js');
  const hit = (title) => passesProductionMatch({ title, url: 'https://example.co.uk/r' }, TOUR);
  assert.equal(hit('Mean Girls, UK tour, Sunderland Empire review'), true);
  assert.equal(hit('Mean Girls national tour review, Denver'), false);
  assert.equal(hit('Mean Girls review, Savoy Theatre'), false);
  const { productionMismatch } = require('../../scripts/lib/drain-unknown-outlets.js');
  const url = 'https://theatreweekly.com/review-mean-girls-uk-tour/';
  assert.equal(productionMismatch(url, TOUR), null);
  assert.equal(productionMismatch(url, RESIDENT), 'tour-stop');
});

test('a star rating with only an excerpt counts when the excerpt says it is the tour', () => {
  const { bodylessCorroboratedByProduction } = require('../../scripts/lib/review-guards.js');
  const ok = (excerpt, show) => bodylessCorroboratedByProduction({ outletStandfirst: excerpt }, show);
  assert.equal(ok('This touring production is a joy at the Mayflower', TOUR), true);
  assert.equal(ok('A joy at the Opera House, Manchester', TOUR), true);
  assert.equal(ok('This touring production is a joy at the Mayflower', RESIDENT), false);
  assert.equal(ok('A joy at the Savoy', TOUR), false);
});

test('a UK tour poster that lists its towns is not refused', () => {
  const { buildVerificationPrompt } = require('../../scripts/lib/verify-image.js');
  assert.doesNotMatch(buildVerificationPrompt({ market: 'regional', venue: TOUR.venue }), /MULTI-CITY touring/);
  assert.match(buildVerificationPrompt({ market: 'regional', venue: RESIDENT.venue }), /MULTI-CITY touring/);
});
