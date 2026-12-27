// BRO-8990 class guard: "Quality: Show Score gap" kept coming back. Replays every past case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const { findShowScoreGaps, pickGapRetries } = require('./showscore-gap-detector.js');
const { checkShowScorePage, jsonLdShowName } = require('./show-score-page-check.js');
const { validatePageMatchesShow } = require('./page-validator.js');
const { extractAudienceData } = require('./show-score-audience-data.js');
const { isNoRatingsYetPage } = require('./showscore-no-ratings.js');
const { productionYearsIn, namesOtherProductionYear } = require('./title-year.js');

const HOUR = 3600000;
const ago = (now, h) => new Date(now - h * HOUR).toISOString();
const ob = (id, openingDate, o = {}) => ({ id, status: 'open', category: 'off-broadway', openingDate, ...o });
const ssUrl = (slug) => `https://www.show-score.com/off-broadway-shows/${slug}`;

// --- Cause 1: a year in the show's own title was read as a production year.
const DEAD = ob('the-dead-1904-off-broadway-2026', '2026-12-01', { title: 'The Dead, 1904', previewsStartDate: '2026-11-21' });
// Trimmed from the live page, 2026-12-22.
const deadPage = (heading = 'The Dead, 1904') => `<title>${heading} | Show Score</title><h1>${heading}</h1>
<script type="application/ld+json">{"@type":"Event","name":"The Dead, 1904","aggregateRating":{"bestRating":5,"worstRating":0,"ratingValue":4.4,"reviewCount":76}}</script>`;

test('The Dead, 1904: its own rated page is accepted', async () => {
  const html = deadPage();
  const r = await checkShowScorePage(html, DEAD, { jsonLdName: jsonLdShowName(html), url: ssUrl('the-dead-1904'), allShows: [DEAD] });
  assert.equal(r.valid, true, r.reason);
});

test('a real other-production year beside the title year is still refused', async () => {
  const r = await validatePageMatchesShow(deadPage('The Dead, 1904 (2018)'), DEAD.title, { openingYear: 2026, skipLlm: true, shows: [DEAD] });
  assert.equal(r.valid, false);
  assert.match(r.reason, /year mismatch/);
});

test('productionYearsIn and the search-result filter', () => {
  assert.deepEqual(productionYearsIn('Review: The Dead, 1904', 'The Dead, 1904'), []);
  assert.deepEqual(productionYearsIn('Summer, 1976 (2023)', 'Summer, 1976'), [1976, 2023]);
  assert.deepEqual(productionYearsIn('Cabaret 2014', 'Cabaret'), [2014]);
  assert.deepEqual(productionYearsIn(undefined, undefined), []);
  assert.equal(namesOtherProductionYear('Review: The Dead, 1904', 'The Dead, 1904', 2026), false);
  assert.equal(namesOtherProductionYear('Cabaret review (2014)', 'Cabaret', 2024), true);
  assert.equal(namesOtherProductionYear('Cabaret 2014 vs 2024', 'Cabaret', 2024), false);
  assert.equal(namesOtherProductionYear('Cabaret review (2014)', 'Cabaret', null), false);
});

test('opening-night discovery uses the shared title-year filter, no private copy', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'discover-opening-night-reviews.js'), 'utf8');
  assert.equal((src.match(/if \(namesOtherProductionYear\(/g) || []).length, 3);
  assert.doesNotMatch(src, /\.match\(\/\\b\(19\\d\{2\}\|20\\d\{2\}\)\\b\/g\)/);
});

// --- Cause 2: the alarm runs daily, but past the opening window only Sunday's run looked.
test('The Holes: mapped on a Tuesday, picked up the same day instead of alarming on Thursday', () => {
  const now = Date.parse('2026-11-24T06:00:00Z');
  const shows = [ob('the-holes', '2026-09-22')];
  assert.deepEqual(pickGapRetries(shows, { 'the-holes': ssUrl('the-holes') }, {}, { now }), ['the-holes']);
});

test('Arias, Oscar Wao, Jest: an unmarked no-ratings page is re-checked within a day, and the marker then quiets the alarm', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  const shows = [ob('arias', '2026-09-23'), ob('oscar-wao', '2024-02-17'), ob('jest', '2026-10-21')];
  const urls = Object.fromEntries(shows.map((s) => [s.id, `https://www.show-score.com/off-off-broadway-shows/${s.id}`]));
  const buzz = { arias: { sources: { showScore: null }, showScoreLastAttempted: '2026-10-14T16:12:40Z' }, jest: { sources: {}, showScoreLastAttempted: '2026-11-11T16:15:31Z' } };
  assert.equal(findShowScoreGaps(shows, urls, buzz, now).length, 3);
  const ids = pickGapRetries(shows, urls, buzz, { now });
  assert.deepEqual(ids, ['oscar-wao', 'arias', 'jest'], 'never checked first, then oldest');
  for (const id of ids) buzz[id] = { sources: {}, showScoreNoRatingsAt: new Date(now).toISOString() };
  assert.deepEqual(findShowScoreGaps(shows, urls, buzz, now + 24 * HOUR), []);
});

test('retries are bounded: checked today, scored, closed, unmapped, other markets, excluded and over-limit are left out', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  const shows = [ob('today', '2026-10-01'), ob('scored', '2026-10-01'), ob('closed', '2026-10-01', { status: 'closed' }), ob('nourl', '2026-10-01'),
    ob('london', '2026-10-01', { category: 'west-end' }), ob('asked', '2026-10-01'), ob('due1', '2026-10-01'), ob('due2', '2026-10-01')];
  const urls = Object.fromEntries(shows.filter((s) => s.id !== 'nourl').map((s) => [s.id, ssUrl(s.id)]));
  const buzz = { today: { sources: {}, showScoreNoRatingsAt: ago(now, 5) }, scored: { sources: { showScore: { score: 80 } } }, due1: { sources: {}, showScoreUkPageAt: ago(now, 30) } };
  assert.deepEqual(pickGapRetries(shows, urls, buzz, { now, exclude: ['asked'] }), ['due2', 'due1']);
  assert.deepEqual(pickGapRetries(shows, urls, buzz, { now, exclude: ['asked'], limit: 1 }), ['due2']);
  assert.deepEqual(pickGapRetries(null, null, null, { now }), []);
});

test('the scraper takes gap retries along on targeted runs, before the all-fresh early exit', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'scrape-show-score-audience.js'), 'utf8');
  const call = src.indexOf('pickGapRetries(showsData.shows');
  assert.ok(call > 0 && call < src.indexOf('All requested shows are fresh'));
});

// --- Cause 3: an ad iframe URL read as "20 reviews" wiped the no-ratings marker.
test('an unrated page stays unrated when the Google ad iframe loads', () => {
  const page = `<section><h2>Seen it? Score it.</h2></section><span class="show-v3-more__score">88</span>
<iframe src="https://td.doubleclick.net/x?tiba=Show%20Score%20%7C%20Arias%20with%20a%20Twist%20NYC%20Reviews%20and%20Tickets&amp;npa=0"></iframe>`;
  const data = extractAudienceData(page, 'arias');
  assert.deepEqual(data, { score: null, reviewCount: null });
  assert.equal(isNoRatingsYetPage(page, data), true);
});

test('real scores and counts still read', () => {
  assert.deepEqual(extractAudienceData(deadPage(), 'dead'), { score: 88, reviewCount: 76 });
  assert.deepEqual(extractAudienceData('<div class="user-score">91%</div><p>1,046 member reviews</p>', 'x'), { score: 91, reviewCount: 1046 });
  assert.equal(extractAudienceData('<p>(12 reviews)</p>', 'x').reviewCount, 12);
});

// --- The check that missed it: a refused good page sat under the 21-day "no ratings yet" grace.
test('a score another job read from the same page ends the stamped grace', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const url = ssUrl('the-dead-1904');
  const urls = { [DEAD.id]: url };
  const buzz = { [DEAD.id]: { sources: { showScore: null }, showScoreLastAttempted: ago(now, 3) } };
  const row = (o) => ({ [DEAD.id]: { showScoreUrl: url, audienceScore: 88, ...o } });
  assert.equal(findShowScoreGaps([DEAD], urls, buzz, now).length, 0);
  assert.equal(findShowScoreGaps([DEAD], urls, buzz, now, row())[0].scoreOnPage, 88);
  assert.equal(findShowScoreGaps([DEAD], urls, buzz, now, row({ showScoreUrl: null }))[0].scoreOnPage, 88, 'a refusal uncaches the URL, so the row can lack it');
  assert.equal(findShowScoreGaps([DEAD], urls, buzz, now, row({ audienceScore: null })).length, 0);
  assert.equal(findShowScoreGaps([DEAD], urls, buzz, now, row({ showScoreUrl: ssUrl('other') })).length, 0);
});
