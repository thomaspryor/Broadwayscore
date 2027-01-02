import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { heuristicClassify } = require('../../scripts/lib/non-review-patterns.js');

// The embarrassing class: wrong-page newspaper OCR scored as a review.
test('flags an LA Times weather page (the shipped 88-score bug)', () => {
  const t = 'SATURDAY, MARCH 8, 2008 LOS ANGELES TIMES CALIFORNIA THE WEATHER VENTURA COUNTY Ojai 75/40 Santa Barbara 67/44 Five-day forecast low temperatures sunrise 6:13a sunset 5:56p tide table high low feet';
  const r = heuristicClassify(t);
  assert.ok(r && r.isNonReview && r.confidence === 'high', 'weather page must be high-confidence non-review');
  assert.equal(r.type, 'weather_page');
});

test('flags a Chicago Tribune sports scoreboard (the shipped 72-score bug)', () => {
  const t = 'SCOREBOARD D 11 MONDAY, OCTOBER 19, 2009 | SECTION 2 | SPORTS | CHICAGO TRIBUNE FOR EXPANDED STATISTICS Joliet at Homewood-Flossmoor Sandburg at Lockport box score standings';
  const r = heuristicClassify(t);
  assert.ok(r && r.isNonReview && r.confidence === 'high', 'sports page must be high-confidence non-review');
  assert.equal(r.type, 'sports_page');
});

// Listings words (Classifieds/Crossword/Horoscope) are NOT gated: they false-
// positive on newspaper nav bars OCR'd alongside real reviews (57 FPs across the
// corpus). Only weather/sports page signals are definitive.
test('does NOT flag newspaper nav-bar words (Classifieds/Crossword) — they FP on real OCR', () => {
  const navOcr = 'The production is thrilling and the direction masterful. ... Classifieds Crossword Horoscope Subscribe';
  assert.equal(heuristicClassify(navOcr), null);
});

test('does NOT flag a genuine theater review (no false positive)', () => {
  const review = 'Monty Python\'s Spamalot, directed by Mike Nichols, opened last night at the Shubert Theatre. The production is amusing, agreeable, forgettable. Tim Curry and Hank Azaria are thrilling, and the staging feels brisk. A standing ovation at the curtain call.';
  assert.equal(heuristicClassify(review), null, 'a real review must not be flagged');
});

test('does NOT flag a review that merely mentions weather or sports in passing', () => {
  const review = 'The staging is stunning. Set on a sweltering July night, the production opened this week to a standing ovation; the direction is masterful and the performances riveting.';
  assert.equal(heuristicClassify(review), null);
});

// Ship-check findings: bare "scoreboard"/weather metaphors must NOT trip the
// hard CI gate (one FP would block all deploys).
test('does NOT flag review metaphors ("scoreboard of emotions", "50/50 gamble")', () => {
  assert.equal(heuristicClassify('This musical is a scoreboard of emotions, brilliantly directed and thrilling from curtain to curtain.'), null);
  assert.equal(heuristicClassify('Partly cloudy skies hang over Act II, a 50/50 gamble that the unfortunately thin book never quite resolves despite riveting performances.'), null);
});

// Still catches the real sports page (scoreboard + sports context).
test('still flags a real sports scoreboard page', () => {
  const r = heuristicClassify('SCOREBOARD SECTION 2 SPORTS CHICAGO TRIBUNE box score standings GB wins losses');
  assert.ok(r && r.confidence === 'high' && r.type === 'sports_page');
});

// A real review that carries incidental scrape boilerplate ("BROWSER UPDATE" /
// "please upgrade your browser") must NOT be flagged high — that boilerplate
// rides along with ~72 genuine WSJ/HuffPost reviews. The reviewSignals guard
// protects them; junk classes are advisory, not a hard gate.
test('does NOT hard-flag a real review carrying browser-update boilerplate', () => {
  const r = heuristicClassify('Please upgrade your browser. BROWSER UPDATE. The production, directed by Mike Nichols, is thrilling; the staging feels brisk and the performances riveting, earning a standing ovation.');
  assert.ok(!r || r.confidence !== 'high', 'real review with boilerplate must not be high-confidence');
});

// BRO-4956: a star rating printed under the headline is the critic's verdict.
test('a lead star-glyph rating is a review, even when it recalls the show\'s Tony nominations', () => {
  const text = '"Jane Eyre: A Musical" at Southwark Playhouse Elephant Louise Penn in South London ★★★★☆ 9 September 2026 This musical adaptation makes its long-awaited British premiere 30 years after its Tony nominations on Broadway.';
  assert.equal(heuristicClassify(text), null);
  assert.ok(heuristicClassify(text.replace('★★★★☆', '')), 'without the stars the awards signal still fires');
});

test('quoted stars in a press release do not veto it (BRO-4956 review)', () => {
  const r = heuristicClassify('★★★★★ The Times. Press release: the producers are delighted to announce the West End transfer, for immediate release.');
  assert.ok(r, 'press release with quoted stars still flagged');
});

// BRO-5824: a real review of a play about a weather forecaster ("the weather
// forecast" as prose) failed the hard CI gate on every Test Suite run.
test('does NOT flag a review that says "the weather forecast" in prose (Pressure, BRO-5824)', () => {
  const review = 'David Haig stars in his own play about a Scottish meteorologist who had to forecast the D-Day landings\n\nIt’s not often that you find a weather forecaster taking up the central position in a piece of drama. Off the top of my head, I can think of two movies. But the Bill Murray character in Groundhog Day reads the weather forecast. Haig plays James Stagg.';
  assert.equal(heuristicClassify(review), null);
});

test('still flags a weather page whose only weather-word signal is a forecast with temperatures', () => {
  const r = heuristicClassify('THE WEATHER Forecast for today: Downtown 75/58, Burbank 81/55, Long Beach 72/60 mostly sunny');
  assert.ok(r && r.confidence === 'high' && r.type === 'weather_page');
});

test('a single "50/50" after "the weather forecast" is prose, not a forecast grid (BRO-5824 review)', () => {
  assert.equal(heuristicClassify('Stagg says the weather forecast is a 50/50 call for the landings, and Haig plays him with dry wit.'), null);
});

test('flags forecast grids with degree signs and single-digit or negative lows', () => {
  for (const t of ['THE WEATHER Forecast: Ojai 75°/40°, Santa Paula 77°/42° clear', 'THE WEATHER Forecast for today: London 8/3, York 7/-2, rain throughout']) {
    const r = heuristicClassify(t);
    assert.ok(r && r.type === 'weather_page' && r.confidence === 'high', t);
  }
});

// BRO-9295: the saved page opened with the paper's own menu, and "| Sports |" in it called the review a sports page.
test('a newspaper site menu above a review is not a sports page (Tampa Tribune, Wonderland)', () => {
  const review = 'Make TBO Your Home Page | Subscribe To The Paper | Advertise With Us | Contact Us | Login\n\nNews | Weather | Community | Entertainment | Sports | Life Jobs | Cars | Homes | Shopping | Classified | Member Center\n\nA spunky modern-day Alice, with curly mop-top of red hair, takes us on a romp through the eight levels and 20 songs of the new musical.';
  assert.equal(heuristicClassify(review), null);
});

test('a sports page header or a scoreboard under a site menu is still a sports page', () => {
  for (const t of [
    'CHICAGO TRIBUNE | SPORTS | SECTION 3 | FRIDAY Bears hold off the Packers in overtime at Soldier Field behind a late field goal',
    'News | Weather | Entertainment | Sports | Business\nSCOREBOARD NFL standings: Bears 5-2, Packers 4-3, Vikings 3-4 in the division this week',
  ]) assert.equal(heuristicClassify(t)?.type, 'sports_page', t);
});
