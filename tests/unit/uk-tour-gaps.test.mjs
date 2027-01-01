/**
 * BRO-10023: a UK tour reviewed on the road must be noticed. Hamilton toured for two years with no page
 * because the UK census step threw away every headline with "tour" in it. Headlines are the real ones.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { tourReviewsOnLondonPages, findTours, missingTours, catalogueMatch, hubHeadline } = require('../../scripts/lib/uk-tour-gaps.js');
const { buildPlan, cardNotes, loadListings } = require('../../scripts/uk-tour-gaps-weekly.js');
const { isUkRegionalVenue } = require('../../scripts/lib/market-label.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { resolveMetro } = require('../../scripts/lib/venue-metro.js');

const row = (o, d, h) => ({ o, d, h, u: `https://example.com/${o}/${d}` });
const HAMILTON = [
  row('whatsonstage', '2023-11-22', 'Hamilton at the Palace Theatre, Manchester – review'),
  row('thereviewshub', '2023-11-23', 'Hamilton – Palace Theatre, Manchester'),
  row('west-end-best-friend', '2024-07-04', 'Review: Hamilton, Birmingham Hippodrome'),
  row('thereviewshub', '2024-03-07', 'Hamilton &#8211; Festival Theatre, Edinburgh'),
  row('thereviewshub', '2024-07-03', 'Hamilton – Birmingham Hippodrome'),
];

test('Hamilton is found from its reviews on the road', () => {
  const [t, ...rest] = missingTours(HAMILTON, []);
  assert.equal(rest.length, 0);
  assert.equal(t.title, 'Hamilton');
  assert.deepEqual([...t.outlets].sort(), ['thereviewshub', 'west-end-best-friend', 'whatsonstage']);
  assert.equal(t.houses.length, 3);
});

test('a tour with its own page is not listed again', () => {
  const page = { id: 'hamilton-uk-tour-regional-2023', title: 'Hamilton', category: 'regional', tags: ['regional', 'uk-tour'], venue: 'Palace Theatre, Manchester (UK and Ireland Tour)', openingDate: '2023-11-11', closingDate: '2025-12-27' };
  assert.equal(missingTours(HAMILTON, [page]).length, 0);
  // The London run is a different production: it must not hide the tour.
  const london = { id: 'hamilton-west-end-2017', title: 'Hamilton', category: 'west-end', tags: [], venue: 'Victoria Palace Theatre', openingDate: '2017-12-21', closingDate: null };
  assert.equal(missingTours(HAMILTON, [london]).length, 1);
});

test('the regional house that made the show stands for its tour, a later staging elsewhere does not', () => {
  const [tour] = findTours(HAMILTON);
  const at = (openingDate) => ({ id: 'x', title: 'Hamilton', category: 'regional', tags: ['regional'], venue: 'Palace Theatre, Manchester', openingDate });
  assert.equal(catalogueMatch(tour, [at('2023-11-01')]).origin, 'x');
  assert.equal(catalogueMatch(tour, [at('2024-05-01')]).origin, null);
  // The same title at a house the tour never played is somebody else's production, here or abroad.
  for (const venue of ['Tron Theatre, Glasgow', 'Lyric Theatre, Sydney, NSW']) assert.equal(catalogueMatch(tour, [{ ...at('2023-11-01'), venue }]).origin, null, venue);
});

test('a listed tour with no closing date stays listed however long it runs', () => {
  const page = { id: 'h', title: 'Hamilton', category: 'regional', tags: ['regional', 'uk-tour'], venue: 'Palace Theatre, Manchester (UK Tour)', openingDate: '2021-01-01', closingDate: null };
  assert.equal(missingTours(HAMILTON, [page]).length, 0);
});

// Real rows from the committed listings: three of the outlets only publish a sitemap date (dateSoft).
test('listings with only sitemap dates still count, a mass re-save day does not', (t) => {
  const dir = makeTmpDir(t, 'uk-tours-');
  const put = (outletId, items) => writeFileSync(join(dir, `${outletId}.manifest.json`), JSON.stringify({ outletId, generatedAt: '2024-08-15T00:00:00Z', items }));
  const it = (publishDate, headline, dateSoft) => ({ url: `https://example.com/${headline.replace(/ /g, '-')}`, publishDate, headline, ...(dateSoft ? { dateSoft } : {}) });
  put('thereviewshub', [it('2023-11-22', 'Hamilton – Palace Theatre, Manchester'), it('2024-06-29', 'Hamilton – Birmingham Hippodrome')]);
  put('west-end-best-friend', [it('2024-03-06', 'review hamilton uk tour', true)]);
  put('all-that-dazzles-uk', [it('2024-06-29', 'review hamilton uk ireland tour', true)]);
  assert.deepEqual(findTours(loadListings(dir).rows).map((t) => t.title), ['Hamilton']);
  put('all-that-dazzles-uk', [it('2024-06-29', 'review hamilton uk ireland tour', true), ...Array.from({ length: 80 }, (_, i) => it('2024-06-29', `review old show ${i}`, true))]);
  assert.equal(findTours(loadListings(dir).rows).length, 0);
  assert.deepEqual(loadListings(dir).incomplete, []);
  writeFileSync(join(dir, 'thereviewshub.manifest.json'), JSON.stringify({ outletId: 'thereviewshub', incomplete: true, items: [] }));
  assert.deepEqual(loadListings(dir).incomplete, ['thereviewshub']);
});

test('separate stagings of a much-produced title are not a tour', () => {
  const same = (title) => [row('thereviewshub', '2026-02-01', `${title} – Crucible, Sheffield`), row('thereviewshub', '2026-02-20', `${title} – Bristol Old Vic`),
    row('thereviewshub', '2026-03-01', `${title} – Curve, Leicester`), row('thestage', '2026-02-02', `${title} review`), row('whatsonstage', '2026-02-03', `${title} review`)];
  for (const t of ['Macbeth', 'Cinderella', 'Swan Lake']) assert.equal(findTours(same(t)).length, 0, t);
  assert.equal(findTours(same('Waitress')).length, 1);
  // Two houses need a review that says it is touring.
  const two = same('Waitress').slice(1);
  assert.equal(findTours(two).length, 0);
  assert.equal(findTours([...two, row('all-that-dazzles-uk', '2026-02-25', 'Review: Waitress (UK Tour)')]).length, 1);
});

test('a longer title that starts the same way does not lend its reviews', () => {
  const rows = [row('thereviewshub', '2026-04-01', 'Annie – Curve, Leicester'), row('thereviewshub', '2026-04-20', 'Annie – Hull New Theatre'), row('thereviewshub', '2026-05-01', 'Annie – Mayflower, Southampton'),
    row('thestage', '2026-04-02', 'Annie Wobbler review'), row('whatsonstage', '2026-04-03', 'Annie Hall review')];
  assert.equal(findTours(rows).length, 0);
});

test('a missing listing is reported, never read as "nothing missing"', () => {
  const now = '2024-08-01T00:00:00Z';
  const shows = [{ id: 'a', title: 'A' }];
  const fresh = (rows) => ({ rows, listings: Object.fromEntries(['thereviewshub', 'whatsonstage', 'thestage', 'theatre-weekly', 'west-end-best-friend'].map((o) => [o, '2024-07-31T12:00:00Z'])) });
  assert.equal(buildPlan(fresh([]), shows, { now }).ok, false);
  assert.equal(buildPlan(fresh(HAMILTON.filter((r) => r.o !== 'thereviewshub')), shows, { now }).ok, false);
  assert.equal(buildPlan(fresh(HAMILTON), [], { now }).ok, false);
  // The Hub's listing stopped half way: earlier stops are missing, so "nothing missing" would be a guess.
  assert.match(buildPlan({ ...fresh(HAMILTON), incomplete: ['thereviewshub'] }, shows, { now }).problems.join(), /partly read/);
  assert.equal(buildPlan({ ...fresh(HAMILTON), incomplete: ['whatsonstage'] }, shows, { now }).ok, true);
  // A failed fetch leaves the committed listing of two months ago on disk.
  assert.equal(buildPlan({ rows: HAMILTON, listings: { thereviewshub: '2024-06-01T00:00:00Z' } }, shows, { now }).ok, false);
  // The Hub alone is not enough: a tour needs three outlets.
  assert.equal(buildPlan({ rows: HAMILTON, listings: { thereviewshub: '2024-07-31T12:00:00Z' } }, shows, { now }).ok, false);
  const plan = buildPlan(fresh(HAMILTON), shows, { now });
  assert.equal(plan.ok, true);
  assert.equal(plan.tours.length, 1);
  assert.match(cardNotes(plan), /Hamilton \(key: hamilton; 3 outlets/);
  assert.equal(buildPlan(fresh(HAMILTON), shows, { now, dispositions: { hamilton: { decision: 'x' } } }).tours.length, 0);
  // A decision about an earlier tour does not cover this one.
  assert.equal(buildPlan(fresh(HAMILTON), shows, { now, dispositions: { hamilton: { decision: 'x', decidedAt: '2022-01-01' } } }).tours.length, 1);
  assert.equal(buildPlan(fresh(HAMILTON), shows, { now, dispositions: { hamilton: { decision: 'x', decidedAt: '2024-07-20' } } }).tours.length, 0);
});

test('a tour page counts as UK regional wherever the tour opened', () => {
  assert.equal(isUkRegionalVenue('Theatre Royal, Plymouth (UK Tour)'), true);
  assert.equal(isUkRegionalVenue('Mayflower Theatre, Southampton (UK and Ireland Tour)'), true);
  assert.equal(isUkRegionalVenue('Mayflower Theatre (UK Tour)'), true);
  assert.equal(isUkRegionalVenue('Goodman Theatre, Chicago, IL'), false);
  assert.equal(resolveMetro('Curve, Leicester (UK Tour)'), 'leicester-uk');
});

test('hub headlines split into title and house', () => {
  assert.deepEqual(hubHeadline('Fisherman&#8217;s Friends – The Musical – Hall for Cornwall, Truro'), { title: 'Fisherman’s Friends – The Musical', house: 'Hall for Cornwall, Truro' });
  assert.equal(hubHeadline('Interview with a director'), null);
});

// The finder's first run on GitHub's machines: The Reviews Hub answered 403, the list came out empty, and only a log line said so.
test('a week the finder could not see files a card instead of passing as "nothing missing"', (t) => {
  const { main } = require('../../scripts/uk-tour-gaps-weekly.js');
  const dir = makeTmpDir(t, 'uk-tour-blind-');
  const shows = join(dir, 'shows.json');
  writeFileSync(shows, JSON.stringify([{ id: 'x', title: 'X' }]));
  const cards = [];
  const dispositions = join(dir, 'dispositions.json');
  writeFileSync(dispositions, '{"titles":{}}');
  const reviews = join(dir, 'reviews.json');
  writeFileSync(reviews, '[{"showId":"x"}]');
  const summary = process.env.GITHUB_STEP_SUMMARY;
  delete process.env.GITHUB_STEP_SUMMARY; // the real job summary must not show this made-up week
  t.after(() => { if (summary) process.env.GITHUB_STEP_SUMMARY = summary; });
  const args = [`--reports-dir=${dir}`, `--shows=${shows}`, `--dispositions=${dispositions}`, `--reviews=${reviews}`, '--now=2026-12-27T00:00:00Z'];
  assert.equal(main([...args, '--card'], (c) => { cards.push(c); return { action: 'created' }; }), 1);
  assert.equal(cards.length, 1);
  assert.match(cards[0].title, /could not read its listings/);
  assert.match(cards[0].notes, /The Reviews Hub listing was not refreshed/);
  assert.equal(main(args, () => assert.fail('no card without --card')), 1);
});

// The Car Man, Dec 2026: Sheffield and Salford reviews were counted on the Sadler's Wells page, so the tour page could not get them.
const CAR_MAN = [
  { id: 'car-man-london', title: 'The Car Man', category: 'off-west-end', venue: "Sadler's Wells", previewsStartDate: '2026-07-28', openingDate: '2026-07-28', closingDate: '2026-08-29' },
  { id: 'car-man-tour', title: 'The Car Man', category: 'regional', tags: ['uk-tour'], venue: 'Curve, Leicester (UK Tour)', openingDate: '2026-06-15', closingDate: '2026-11-21' },
  { id: 'mamma-london', title: 'Mamma Mia!', category: 'west-end', venue: 'Novello Theatre', openingDate: '1999-04-06', closingDate: null },
  { id: 'mamma-tour', title: 'Mamma Mia!', category: 'regional', tags: ['uk-tour'], venue: 'Liverpool Empire, Liverpool (UK Tour)', openingDate: '2025-10-28', closingDate: '2027-09-04' },
];
const rev = (showId, publishDate, url) => ({ showId, publishDate, url });

test('a tour-stop review counted on the London page is listed for a move; London reviews are not', () => {
  const rows = [
    { o: 'thereviewshub', d: '2026-05-14', h: 'Mamma Mia! – Birmingham Hippodrome', u: 'https://www.thereviewshub.com/mamma-mia-birmingham/' },
    { o: 'thereviewshub', d: '2026-05-20', h: 'Mamma Mia! – Novello Theatre, London', u: 'https://www.thereviewshub.com/mamma-mia-novello/' },
    { o: 'thereviewshub', d: '2026-05-21', h: 'Mamma Mia! – Novello Theatre', u: 'https://www.thereviewshub.com/mamma-mia-novello-2/' },
    { o: 'thereviewshub', d: '2026-05-22', h: 'Mamma Mia! – Novello Theatre, Manchester', u: 'https://www.thereviewshub.com/mamma-mia-manchester/' },
  ];
  const found = tourReviewsOnLondonPages([
    rev('car-man-london', '2026-07-22', 'https://a.example/sheffield'), // before the London run
    rev('car-man-london', '2026-08-02', 'https://a.example/sadlers'), // inside it
    rev('car-man-london', '2015-07-20', 'https://a.example/old'), // no tour covers it
    rev('car-man-tour', '2026-06-24', 'https://a.example/salford'), // already right
    rev('mamma-london', '2026-05-14', 'https://thereviewshub.com/mamma-mia-birmingham'), // open run: only the house tells
    rev('mamma-london', '2026-05-20', 'https://www.thereviewshub.com/mamma-mia-novello/'),
    rev('mamma-london', '2026-05-21', 'https://www.thereviewshub.com/mamma-mia-novello-2/'),
    rev('mamma-london', '2026-05-22', 'https://www.thereviewshub.com/mamma-mia-manchester/'), // a namesake house
    rev('mamma-london', null, 'https://a.example/undated'),
  ], CAR_MAN, rows);
  assert.deepEqual(found.map((f) => [f.url, f.to]), [
    ['https://a.example/sheffield', 'car-man-tour'],
    ['https://thereviewshub.com/mamma-mia-birmingham', 'mamma-tour'],
    ['https://www.thereviewshub.com/mamma-mia-manchester/', 'mamma-tour'],
  ]);
});

test('misfiled tour reviews reach the card even in a week with no new tour, can be dismissed, and an unreadable reviews file is said', () => {
  const now = '2024-08-01T12:00:00Z';
  const day = '2024-08-01T06:00:00Z';
  const listings = { thereviewshub: day, whatsonstage: day, thestage: day, 'theatre-weekly': day, britishtheatrecom: day };
  const input = { rows: HAMILTON, listings };
  const shows = [
    { id: 'h-tour', title: 'Hamilton', category: 'regional', tags: ['uk-tour'], venue: 'Palace Theatre, Manchester (UK Tour)', openingDate: '2023-11-11', closingDate: '2025-12-27' },
    { id: 'h-london', title: 'Hamilton', category: 'west-end', venue: 'Victoria Palace Theatre', openingDate: '2017-12-21', closingDate: null },
  ];
  const plan = buildPlan(input, shows, { now, reviews: [rev('h-london', '2024-07-03', 'https://example.com/thereviewshub/2024-07-03')] });
  assert.equal(plan.tours.length, 0);
  assert.equal(plan.misfiled.length, 1);
  assert.match(cardNotes(plan), /1 review\(s\) of a tour stop.*[\s\S]*h-london -> h-tour/);
  const url = 'https://example.com/thereviewshub/2024-07-03';
  assert.equal(buildPlan(input, shows, { now, reviews: [rev('h-london', '2024-07-03', url)], reviewDispositions: { [url]: { decision: 'london' } } }).misfiled.length, 0);
  // Unreadable reviews are said out loud and do not hide the missing-tour check.
  const unread = buildPlan(input, [shows[1]], { now, reviews: [] });
  assert.equal(unread.reviewsUnread, true);
  assert.equal(unread.tours.length, 1);
});

test('reviews of a listed London run do not count towards the tour, nor get offered for its page', () => {
  // Heathers, 2026-W53: eight outlets on the card, six of them reviewing the London run we list.
  const london = { id: 'heathers-london', title: 'Heathers the Musical', category: 'off-west-end', venue: 'The Arts at Marble Arch', openingDate: '2026-07-14', closingDate: '2026-08-22' };
  const hub = (d, house) => ({ o: 'thereviewshub', d, h: `Heathers the Musical – ${house}`, u: `https://www.thereviewshub.com/heathers-${d}/` });
  const inLondon = [hub('2026-07-14', 'The Arts at Marble Arch, London'),
    ...['thestage', 'allthatdazzles', 'theatreweekly'].map((o) => row(o, '2026-07-14', 'Heathers the Musical review'))];
  const onTheRoad = [hub('2026-09-16', 'Belgrade Theatre, Coventry'), hub('2026-09-23', 'Darlington Hippodrome'), hub('2026-10-22', 'Lyceum Theatre, Sheffield')];
  const held = inLondon.map((r) => ({ showId: london.id, url: r.u.replace('https://', 'https://www.').replace('www.www.', 'www.') }));
  const rows = [...inLondon, ...onTheRoad];
  const [lead] = missingTours(rows, [london], { reviews: held });
  assert.deepEqual(lead.outlets, ['thereviewshub'], 'only the outlet that saw it on the road');
  assert.deepEqual(lead.houses.filter((h) => /London/.test(h)), [], 'the card names only theatres on the road');
  assert.equal(lead.short, true, 'still listed, marked as needing a search');
  assert.match(cardNotes({ week: '2026-W53', tours: [lead], capped: [], misfiled: [] }), /search the web for more reviews/);

  const own = ['theatreandtonic', 'fairypowered'].map((o) => row(o, '2026-10-01', 'Heathers the Musical review'));
  const [t] = missingTours([...rows, ...own], [london], { reviews: held });
  assert.equal(t.short, false);
  assert.deepEqual([...t.outlets].sort(), ['fairypowered', 'theatreandtonic', 'thereviewshub']);
  const urls = (l) => l.map((r) => r.u);
  assert.deepEqual(urls(t.reviews).filter((u) => urls(inLondon).includes(u)), []);

  // Not filed on any page yet: the theatre in the headline or link is enough (High Society at the Barbican, 2026-12-29).
  const at = (d, h, u) => ({ o: 'british-theatre', d, h, u: `https://www.britishtheatreguide.info/reviews/${u}` });
  const arch = at('2026-07-16', 'Heathers the Musical', 'heathers-the-musical-arts-at-marble-arch-1');
  const leeds = at('2026-08-20', 'Heathers the Musical', 'heathers-the-musical-darlington-hippodrome-2');
  const [n] = missingTours([...rows, arch, leeds], [london], { reviews: [{ showId: london.id, url: leeds.u }] });
  assert.equal(urls(n.reviews).includes(arch.u), false, 'London review nobody has filed');
  assert.equal(urls(n.reviews).includes(inLondon[0].u), false, 'the hub names London itself');
  assert.equal(urls(n.reviews).includes(leeds.u), true, 'a road review filed on the London page');

  // A tour stop filed on the London page by mistake still counts: by its theatre, or by a date outside the run.
  const misfiled = [...held, { showId: london.id, url: onTheRoad[0].u }, ...own.map((r) => ({ showId: london.id, url: r.u }))];
  assert.equal(missingTours([...rows, ...own], [london], { reviews: misfiled })[0].short, false);
});

test('a tour only The Reviews Hub reviewed is still listed, marked short', () => {
  // Matilda, Dirty Dancing and Jersey Boys had one or two of the outlets we list and up to thirteen on the web (2026-12-29).
  const hub = (d, house, title = 'Dirty Dancing') => ({ o: 'thereviewshub', d, h: `${title} – ${house}`, u: `https://www.thereviewshub.com/x-${d}-${house.length}/` });
  const stops = ['Sunderland Empire', 'King’s Theatre, Glasgow', 'Edinburgh Playhouse'];
  const [t, ...rest] = missingTours(stops.map((h, i) => hub(`2026-10-0${i + 1}`, h)), []);
  assert.equal(rest.length, 0);
  assert.equal(t.short, true);
  assert.equal(missingTours(HAMILTON, [])[0].short, false);
  // Two theatres and nobody calling it a tour is usually two productions; dance companies and concerts have no page.
  assert.equal(missingTours(stops.slice(0, 2).map((h, i) => hub(`2026-10-0${i + 1}`, h)), []).length, 0);
  assert.equal(missingTours(stops.map((h, i) => hub(`2026-10-0${i + 1}`, h, 'Northern Ballet’s Merlin')), []).length, 0);
});
