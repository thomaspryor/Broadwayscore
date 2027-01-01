// BRO-10427: Deadline prints a whole season of reviews on one /feature/ page. We blocked the page, so 19 reviews that
// exist nowhere else (Hell's Kitchen, Suffs, Purpose...) never showed. Synthetic text, invented shows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const SHOWS = [
  { id: 'night-ferry-2024', title: 'Night Ferry', openingDate: '2024-04-25', venue: 'Helen Hayes Theater' },
  { id: 'paper-moon-rising-2024', title: 'Paper Moon Rising', openingDate: '2024-04-22', venue: 'Ethel Barrymore Theatre' },
  { id: 'copper-hill-2024', title: 'Copper Hill', openingDate: '2024-04-22', venue: 'James Earl Jones Theatre' },
  { id: 'the-long-table-2024', title: 'The Long Table', openingDate: '2024-04-18', venue: 'Music Box Theatre' },
  { id: 'paper-moon-rising-1996', title: 'Paper Moon Rising', openingDate: '1996-04-22', venue: 'Ethel Barrymore Theatre' },
];
require('../../scripts/lib/shows-json-fixture.js').useShowsFixture(SHOWS);

const { isolateForIngest, isolateMultiShowSection } = require('../../scripts/lib/multi-show-section-extract.js');
const { findDeadlineSeasonHeadings, venueMatches } = require('../../scripts/lib/deadline-season-page.js');
const { isBlockedReviewUrl } = require('../../scripts/lib/domain-filters.js');

const URL_ = 'https://deadline.com/feature/broadway-show-reviews-spring-2024-1235866317/';
// The extractors run labels together ("April 25Venue:", "TheaterDirector:"), as on the real page.
const PAGE = 'The season in review, newest first. '
  + 'Opening night: April 25Venue: The Hayes TheaterDirector: A. Name Deadline’s takeaway: The ferry leaves late and never docks. '
  + 'Opening night: April 22Venue: James Earl Jones TheatreDirector: B. Name Deadline’s takeaway: Copper shines in patches. '
  + 'Opening night: April 22Venue: Ethel Barrymore TheatreDirector: C. Name Deadline’s takeaway: The moon does most of the work. '
  + 'Opening night: April 18, 2024Venue: The Music Box TheatreDirector: D. Name Deadline’s takeaway: A feast. To read full review, click on show title above.';
const cut = (showTitle) => isolateForIngest({ url: URL_, text: PAGE, showTitle, criticName: 'G. Critic', ownerShowIds: () => [] });

test('each show gets its own entry, dated its own opening night', () => {
  const ferry = cut('Night Ferry');
  assert.equal(ferry.isolated, true);
  assert.match(ferry.text, /never docks/);
  assert.doesNotMatch(ferry.text, /Copper|moon|feast/);
  assert.equal(ferry.publishDate, '2024-04-25');
  assert.equal(ferry.criticName, 'G. Critic');
  // Two shows opened the same night: the theater tells them apart.
  assert.match(cut('Copper Hill').text, /patches/);
  assert.match(cut('Paper Moon Rising').text, /does most of the work/);
  assert.equal(cut('Paper Moon Rising').publishDate, '2024-04-22');
});

test('an entry that only points at the full review elsewhere is refused, and so is a show not on the page', () => {
  assert.equal(cut('The Long Table').refuse, true);
  assert.equal(cut('Somebody Else’s Show').refuse, true);
  assert.equal(isolateMultiShowSection(URL_, PAGE, 'The Long Table').action, 'refuse');
});

test('an entry we cannot tie to one show belongs to nobody and still ends the entry before it', () => {
  const heads = findDeadlineSeasonHeadings(PAGE, SHOWS.filter((s) => s.title !== 'Copper Hill'));
  assert.deepEqual(heads.map((h) => h.title), ['Night Ferry', '', 'Paper Moon Rising', 'The Long Table']);
});

test('theaters match by name, not by filler words', () => {
  assert.equal(venueMatches('Broadway’s Barrymore Theatre Written by: X', 'Ethel Barrymore Theatre'), true);
  assert.equal(venueMatches('Harvey Theater at BAM (Off Broadway)', 'BAM Harvey Theater'), true);
  assert.equal(venueMatches('Broadway’s Hudson Theatre Book by', 'Hayes Theater'), false);
});

test('only the season page is let through; other Deadline features stay blocked', () => {
  assert.equal(isBlockedReviewUrl(URL_), false);
  assert.equal(isBlockedReviewUrl('https://deadline.com/feature/broadway-2024-tony-nominees-gallery-1235900000/'), true);
  assert.equal(isBlockedReviewUrl('https://example.com/feature/broadway-show-reviews-spring-2024-1/'), true);
});
