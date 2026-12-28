// BRO-10153 (reader feedback #1259): closed shows from before Show Score existed were never looked up,
// so Beauty and the Beast (1994-2007) went without its 1,386 Show Score ratings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findUnmappedShows, findLegacyUnmappedShows, pickLegacyBackfill, findScorelessClosedShows, LEGACY_RETRY_MS } = require('./showscore-gap-detector.js');
const { extractSearchCandidates, isSearchResultsPage } = require('./show-score-search.js');
const { preEraVenueConflict } = require('./show-score-venue-match.js');

const NOW = Date.parse('2026-12-28T00:00:00Z');
const batb = { id: 'beauty-and-the-beast-1994', title: 'Beauty and the Beast', status: 'closed', category: 'broadway', openingDate: '1994-04-18', closingDate: '2007-07-29', venue: 'Palace Theatre' };
const small = { id: 'small-1999', title: 'Small', status: 'closed', category: 'broadway', openingDate: '1999-01-01', closingDate: '1999-02-01' };
const recent = { id: 'recent-2019', title: 'Recent', status: 'closed', category: 'broadway', openingDate: '2019-01-01', closingDate: '2019-02-01' };
const buzz = { [batb.id]: { sources: { mezzanine: { score: 86, reviewCount: 106 }, showScore: null } }, [small.id]: { sources: { mezzanine: { reviewCount: 2 } } } };

test('a show that closed before 2015 is queued, most-rated first, and kept out of the health warning list', () => {
  const shows = [small, recent, batb];
  assert.deepEqual(findLegacyUnmappedShows(shows, {}, buzz, {}, NOW).map((h) => h.id), [batb.id, small.id]);
  assert.deepEqual(findUnmappedShows(shows, {}, buzz, {}, NOW).map((h) => h.id), [recent.id]);
});

test('mapped, scored, open, tour and superseded shows are not queued', () => {
  const one = (s, urls = {}, b = {}, all = [s]) => findLegacyUnmappedShows(all, urls, b, {}, NOW).length;
  assert.equal(one(batb), 1);
  assert.equal(one(batb, { [batb.id]: 'https://www.show-score.com/broadway-shows/x' }), 0);
  assert.equal(one(batb, {}, { [batb.id]: { sources: { showScore: { score: 90 } } } }), 0);
  assert.equal(one({ ...batb, status: 'open', closingDate: null }), 0);
  assert.equal(one({ ...batb, category: 'tour' }), 0);
  // Show Score keeps one page per title: a later Broadway revival owns it.
  const revival = { ...batb, id: 'batb-2012', openingDate: '2012-01-01', closingDate: '2013-01-01' };
  assert.deepEqual(findLegacyUnmappedShows([batb, revival], {}, {}, {}, NOW).map((h) => h.id), ['batb-2012']);
});

test('the weekly batch is capped, skips recent misses and takes never-tried shows first', () => {
  const at = (ms) => new Date(NOW - ms).toISOString();
  const hits = [
    { id: 'tried-lately', lastAttempt: at(864e5) },
    { id: 'tried-long-ago', lastAttempt: at(LEGACY_RETRY_MS + 864e5) },
    { id: 'big', lastAttempt: null },
    { id: 'little', lastAttempt: null },
  ];
  assert.deepEqual(pickLegacyBackfill(hits, NOW), ['big', 'little', 'tried-long-ago']);
  assert.deepEqual(pickLegacyBackfill(hits, NOW, 1), ['big']);
});

test('a mapped pre-2015 show that never got a score is retried', () => {
  const urls = { [batb.id]: 'https://www.show-score.com/broadway-shows/beauty-and-the-beast-disney' };
  assert.deepEqual(findScorelessClosedShows([batb], urls, buzz, NOW).map((h) => [h.id, h.preEra]), [[batb.id, true]]);
  assert.equal(findScorelessClosedShows([recent], { [recent.id]: 'https://www.show-score.com/broadway-shows/r' }, {}, NOW)[0].preEra, false);
});

test('Show Score search finds the Disney page, not the Off-Broadway ones', () => {
  const html = [
    '<a class="show__poster-wrapper" title="Beauty and the Beast (New Victory)" href="/off-broadway-shows/beauty-and-the-beast-new-victory">',
    '<a class="show__poster-wrapper" title="Beauty and the Beast (Disney)" href="/broadway-shows/beauty-and-the-beast-disney">',
  ].join('');
  assert.deepEqual(extractSearchCandidates(html, batb), ['https://www.show-score.com/broadway-shows/beauty-and-the-beast-disney']);
});

test('a pre-era page is only trusted when it names our venue', () => {
  const page = (v) => `<survey-review-modal country-code='us' show-id='1079' show-name='Beauty and the Beast (Disney)' venue-name='${v}'></survey-review-modal>`;
  assert.equal(preEraVenueConflict(page('Palace Theatre'), batb), null);
  assert.match(preEraVenueConflict(page('Abrons Arts Center'), batb), /Abrons Arts Center/);
  assert.match(preEraVenueConflict('<html></html>', batb), /no venue/);
  // A renamed Broadway house is the same house, for Broadway shows only.
  assert.equal(preEraVenueConflict(page('Gerald Schoenfeld Theatre'), { ...batb, venue: 'Plymouth Theatre' }), null);
  assert.equal(preEraVenueConflict(page('Lyric Theatre'), { ...batb, venue: 'Foxwoods Theatre' }), null);
  assert.equal(preEraVenueConflict(page('Lena Horne Theatre'), { ...batb, venue: 'Brooks Atkinson Theatre' }), null);
  assert.notEqual(preEraVenueConflict(page('National Theatre'), { ...batb, category: 'off-broadway', venue: 'Nederlander Theatre' }), null);
});

test('an empty Show Score result page is a miss, a blocked page is not', () => {
  assert.equal(isSearchResultsPage('<title>Show Score | \u201cNewsies\u201d search results</title>'), true);
  assert.equal(isSearchResultsPage('<title>Just a moment...</title>'), false);
  assert.equal(isSearchResultsPage(undefined), false);
});

test('the weekly scraper queues these shows and never bills slug guesses for them', () => {
  const src = fs.readFileSync(new URL('../scrape-show-score-audience.js', import.meta.url), 'utf8');
  assert.match(src, /pickLegacyBackfill\(legacy\)\) \{ legacyBackfillIds\.add\(id\); closedBackfillIds\.add\(id\); \}/);
  assert.match(src, /legacyBackfillIds\.has\(show\.id\) \? 0 :/);
  // Gated on the show, not the weekly batch: --shows and bulk runs discover these too.
  assert.equal(src.match(/closedBeforeShowScore\(show\)[^?]*\? preEraVenueConflict\(html, show\)/g)?.length, 2, 'checked at discovery and at scrape');
  assert.match(src, /!url && searchUnavailable && legacyBackfillIds\.has\(show\.id\)/);
  assert.match(src, /h\.preEra && closedBackfillIds\.has\(h\.id\)\) legacyBackfillIds\.add/);
});
