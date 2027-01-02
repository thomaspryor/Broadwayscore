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
const { planIsolation } = require('../../scripts/lib/multi-show-isolation-plan.js');
const { isBlockedReviewUrl } = require('../../scripts/lib/domain-filters.js');

const URL_ = 'https://deadline.com/feature/broadway-show-reviews-spring-2024-1235866317/';
// The extractors run labels together ("April 25Venue:", "TheaterDirector:"), as on the real page.
const PAGE = 'The season in review, newest first. '
  + 'Opening night: April 25Venue: The Hayes TheaterDirector: A. Name Deadline’s takeaway: The ferry leaves late and never docks. '
  + 'Opening night: April 22Venue: James Earl Jones TheatreDirector: B. Name Deadline’s takeaway: Copper shines in patches. '
  + 'Opening night: April 22Venue: Ethel Barrymore TheatreDirector: C. Name Deadline’s takeaway: The moon does most of the work. '
  + 'Opening night: April 18, 2024Venue: The Music Box TheatreDirector: D. Name Deadline’s takeaway: A feast. To read full review, click on show title above.';
const cut = (showId) => isolateForIngest({ url: URL_, text: PAGE, showTitle: SHOWS.find((s) => s.id === showId)?.title || '', showId, criticName: 'G. Critic', ownerShowIds: () => [] });

test('each show gets its own entry, dated its own opening night', () => {
  const ferry = cut('night-ferry-2024');
  assert.equal(ferry.isolated, true);
  assert.match(ferry.text, /never docks/);
  assert.doesNotMatch(ferry.text, /Copper|moon|feast/);
  assert.equal(ferry.publishDate, '2024-04-25');
  assert.equal(ferry.criticName, 'G. Critic');
  // Two shows opened the same night: the theater tells them apart.
  assert.match(cut('copper-hill-2024').text, /patches/);
  assert.match(cut('paper-moon-rising-2024').text, /does most of the work/);
  assert.equal(cut('paper-moon-rising-2024').publishDate, '2024-04-22');
});

test('an entry that only points at the full review elsewhere is refused, and so is a show not on the page', () => {
  assert.equal(cut('the-long-table-2024').refuse, true);
  assert.equal(cut('someone-elses-show-2024').refuse, true);
});

test('another production of the same title never gets the entry, and a caller that names no production is refused', () => {
  assert.equal(cut('paper-moon-rising-1996').refuse, true);
  assert.equal(isolateMultiShowSection(URL_, PAGE, 'Paper Moon Rising').action, 'refuse');
});

test('a whole page already stored is cut to the entry, dated, and allowed to share its address', () => {
  const stored = { url: URL_, fullText: PAGE, publishDate: '2024-07-01' };
  const plan = planIsolation(stored, 'copper-hill-2024', '2027-01-01T00:00:00Z');
  assert.match(plan.data.fullText, /patches/);
  assert.doesNotMatch(plan.data.fullText, /ferry|moon/);
  assert.equal(plan.data.publishDate, '2024-04-22');
  assert.equal(plan.data.allowCrossShowUrl, true);
  assert.equal(planIsolation(stored, 'paper-moon-rising-1996', '2027-01-01T00:00:00Z').refused, true);
  assert.deepEqual(cut('copper-hill-2024').writeFields, { allowCrossShowUrl: true });
});

test('an entry we cannot tie to one show belongs to nobody and still ends the entry before it', () => {
  const heads = findDeadlineSeasonHeadings(PAGE, SHOWS.filter((s) => s.title !== 'Copper Hill'));
  assert.deepEqual(heads.map((h) => h.title), ['Night Ferry', '', 'Paper Moon Rising', 'The Long Table']);
});

test('a page whose entries cannot be read is refused, never stored whole; an entry cut earlier stays as it is', () => {
  assert.equal(isolateMultiShowSection(URL_, 'The season in review, with no entries the reader knows.', 'Night Ferry', [], { showId: 'night-ferry-2024' }).action, 'refuse');
  assert.equal(isolateMultiShowSection(URL_, cut('night-ferry-2024').text, 'Night Ferry', [], { showId: 'night-ferry-2024' }).action, 'single-section');
  const split = PAGE.replace(/Venue:/g, '\nVenue: ');
  assert.match(isolateMultiShowSection(URL_, split, 'Night Ferry', [], { showId: 'night-ferry-2024' }).text, /never docks/);
});

test('a year printed on only one entry dates the others on both sides of it', () => {
  const dates = (t) => findDeadlineSeasonHeadings(t, SHOWS).map((h) => h.date);
  const entry = (d) => `Opening night: ${d} Venue: The Hayes Theater Text. `;
  assert.deepEqual(dates(entry('January 9') + entry('December 12, 2024') + entry('October 3')), ['2025-01-09', '2024-12-12', '2024-10-03']);
  assert.deepEqual(dates(entry('January 9, 2025') + entry('December 12')), ['2025-01-09', '2024-12-12']);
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

test('an accent in a theater name does not stop the match', () => {
  assert.equal(venueMatches('Théâtre Molière Theatre Director: A Person', 'Moliere Theatre'), true);
});

test('a heading written with coded spaces is still found, and does not run into the show before it', () => {
  const coded = PAGE.replace('Opening night: April 22Venue: James', 'Opening night:&#xA0; April 22 Venue: &#xA0;James');
  const get = (showId) => isolateForIngest({ url: URL_, text: coded, showTitle: '', showId, criticName: 'G. Critic', ownerShowIds: () => [] });
  assert.match(get('copper-hill-2024').text, /patches/);
  assert.doesNotMatch(get('night-ferry-2024').text, /Copper|patches/);
});

test('an entry that still holds a second opening is refused, never stored with a neighbour on the end', () => {
  const odd = PAGE.replace('Opening night: April 22Venue: James', 'Opening night: 22 April Venue: James');
  const out = isolateForIngest({ url: URL_, text: odd, showTitle: '', showId: 'night-ferry-2024', criticName: 'G. Critic', ownerShowIds: () => [] });
  assert.equal(out.refuse, true);
});

test('a verdict made on the whole page does not follow the entry cut from it', () => {
  const stored = { url: URL_, fullText: PAGE, contentVerification: { wrongArticle: true, articleType: 'listicle' } };
  const plan = planIsolation(stored, 'copper-hill-2024', '2027-01-01T00:00:00Z');
  assert.equal(plan.data.contentVerification.wrongArticle, false);
  assert.equal(plan.data.contentVerification.staleWholePostVerdict, true);
});
