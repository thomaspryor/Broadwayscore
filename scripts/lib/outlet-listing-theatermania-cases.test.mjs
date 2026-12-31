// BRO-8190: every TheaterMania review the first pass lost between 2026-10-30 and 2026-12-15, replayed through the
// poller's own feed parser and filing decision (parseWpApiPosts, decideFiling, confirmOnPage) in the opening-window run.
// Headlines, urls and post times are the site's own; show rows are shows.json's. Blue Man Group had been "fixed" once and
// was lost again as soon as its cast list was filled in, which a test of the title rule alone could not see.
// Run: node --test scripts/lib/outlet-listing-theatermania-cases.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const people = (...names) => names.map((name) => ({ name, role: 'Actor' }));
const row = (id, title, venue, previewsStartDate, openingDate, cast = [], extra = {}) =>
  ({ id, title, venue, previewsStartDate, openingDate, cast, creativeTeam: [], status: 'open', category: 'off-broadway', market: 'broadway', ...extra });
const CASES = [
  { show: row('the-blue-violinist-over-west-end-avenue-off-broadway-2026', 'The Blue Violinist Over West End Avenue', 'Theatre Row', '2026-10-28', '2026-11-01', people('Ali Axelrad')),
    headline: 'Review: The Blue Violinist Over West End Avenue, Shouting About Israel on the Upper West Side',
    slug: 'review-the-blue-violinist-over-west-end-avenue-shouting-about-israel-on-the-upper-west-side_1858817', posted: '2026-11-03T22:24:25Z', sweptAt: '2026-11-04T00:02:19Z' },
  // The review names no performer: only the whole title and the house.
  { show: row('blue-man-group-a-new-holiday-surprise-2026', 'Blue Man Group “A New Holiday Surprise”', 'Lunt-Fontanne Theatre', '2026-11-12', '2026-11-17', people('Kaylie Brooke', 'Dan Cooper', 'Wes Day'),
    { category: 'broadway', creativeTeam: [{ name: 'Matt Ramsey', role: 'Director' }] }),
    headline: 'Review: Blue Man Group&#8217;s Broadway Christmas Show Is a Lump of Coal',
    slug: 'review-blue-man-groups-broadway-christmas-show-is-a-lump-of-coal_1860029', posted: '2026-11-18T02:00:00Z',
    page: 'Their Broadway debut at the Lunt-Fontanne Theatre: Blue Man Group “A New Holiday Surprise.”' },
  { show: row('fantasma-off-broadway-2026', 'Fantasma', '59E59 Theaters', '2026-11-07', '2026-11-22', people('Zabryna Guevara')),
    headline: 'Review: Chuchitos, Politics, and Family Collide in Fantasma at 59E59 Theaters',
    slug: 'review-chuchitos-politics-and-family-collide-in-fantasma-at-59e59-theaters_1860616', posted: '2026-11-23T16:23:56Z', sweptAt: '2026-11-23T17:14:49Z' },
  { show: row('imitation-of-life-off-broadway-2026', 'Imitation of Life', 'The Old Vic', '2026-11-21', '2026-12-09', people('Adrienne Warren')),
    headline: 'Review: Imitation of Life, John Legend and Lynn Nottage&#8217;s Golden Age Throwback',
    slug: 'review-imitation-of-life-john-legend-and-lynn-nottages-golden-age-throwback_1861696', posted: '2026-12-10T15:34:35Z', sweptAt: '2026-12-10T16:28:14Z' },
  // shows.json still carried the announced openingDate when the review went up.
  { show: row('spring-awakening-off-broadway-2026', 'Spring Awakening', 'Studio Seaview', '2026-11-27', '2026-12-17', [], { status: 'previews' }),
    headline: 'Review: Danya Taymor&#8217;s Very Nice College Production of Spring Awakening',
    slug: 'review-danya-taymors-very-nice-college-production-of-spring-awakening_1862001', posted: '2026-12-14T15:00:00Z' },
  // Posted seven days after opening, past the 0-3 day window.
  { show: row('hole-off-broadway-2026', 'HOLE!', 'Playwrights Horizons', '2026-11-24', '2026-12-08', people('Jake Brasch', 'Nadja Leonhard-Hooper')),
    headline: 'Review: Hole!, a Raunchy Post-Apocalyptic Musical Adventure',
    slug: 'review-hole-a-raunchy-post-apocalyptic-musical-adventure_1862023', posted: '2026-12-15T15:58:42Z',
    page: 'Jake Brasch and Nadja Leonhard-Hooper wrote Hole! for Playwrights Horizons.' },
  // Same outlet, lost by the listing poller and caught by the site search: formatting tags typed into the title.
  { show: row('a-view-from-the-bridge-off-broadway-2026', 'A View from the Bridge', 'La MaMa Experimental Theatre Club', '2026-11-27', '2026-12-13', people('Sam Rockwell')),
    headline: 'Review: In &lt;I&gt;A View from the Bridge&lt;/I&gt;, Sam Rockwell Plays Arthur Miller’s Tragic Longshoreman',
    slug: 'review-in-ia-view-from-the-bridge-i-sam-rockwell-plays-arthur-millers-tragic-longshoreman_1862012', posted: '2026-12-14T16:03:08Z' },
];
// Fixture registry, not live core data (BRO-8107 live-data lane).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture(CASES.map((c) => c.show)));
require('./show-names').setPressNameShows(CASES.map((c) => c.show));
const ow = require('./outlet-opening-window.js');
const og = require('./opening-grade.js');
const helpers = require('./outlet-listing-helpers.js');
const { decideFiling } = require('./outlet-item-filing.js');
const { confirmOnPage, WP_API_CONFIG } = require('../outlet-listing-poller.js');
const CFG = WP_API_CONFIG.theatermania;
const HOUR = 3600e3;
const find = (id) => CASES.find((c) => c.show.id.startsWith(id));

async function filedTo(c, { page = c.page || '', others = [] } = {}) {
  const now = Date.parse(c.posted) + HOUR; // the next hourly read
  const allShows = [...CASES.map((x) => x.show).filter((s) => s.previewsStartDate <= c.posted.slice(0, 10)), ...others];
  const activeShows = ow.selectWindowShows(allShows, now);
  const [item] = helpers.parseWpApiPosts([{ link: `https://www.theatermania.com/news/${c.slug}/`, title: { rendered: c.headline }, date: c.posted.slice(0, 19) }], new Date(now - 7 * 24 * HOUR));
  assert.ok(CFG.urlFilter.test(item.url));
  const html = `<html><body><h1>${item.headline}</h1><p>${page} ${'It runs ninety minutes. '.repeat(100)}</p></body></html>`;
  const { matchedShows } = await decideFiling(item, {
    outletId: 'theatermania', outletCfg: CFG, win: true, activeShows, feedPool: activeShows, lateShows: ow.selectLateWindowShows(allShows, now),
    liveShows: allShows, allShows, now, log: () => {},
    confirm: (url, candidates, { lateOnly, ...o }) => confirmOnPage(url, candidates, { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }, { ...o, fetcher: async () => html }),
  });
  return matchedShows.map((s) => s.id);
}

for (const c of CASES) {
  test(`${c.show.title}: the opening-window run files TheaterMania's review`, async () => {
    assert.deepEqual(await filedTo(c), [c.show.id]);
  });
}

test('the collision retry reads the page with the headline, so title and house stand in for a credit there too', async () => {
  const show = row('winter-garden-story-off-broadway-2026', 'The Winter Garden Story', 'Asylum NYC', '2026-11-05', '2026-11-12', people('A Performer'));
  const retry = (house) => helpers.collisionBylineRetry({
    show, url: 'https://www.thereviewshub.com/x/', headline: "'The Winter Garden Story' Off-Broadway review — a triumph", outletId: 'thereviewshub', publishDate: '2026-11-13',
    fetchHtml: async () => `<html><head><meta name="author" content="The Reviews Hub - London" /></head><body><div class="sub-title">Reviewer: Clare Doyle</div><p>The Winter Garden Story is at ${house}.</p></body></html>`,
    slotCritic: (name) => name, write: () => ({ action: 'new' }),
  });
  assert.deepEqual(await retry('Asylum NYC'), { retried: true, criticName: 'Clare Doyle', result: { action: 'new' } });
  assert.equal((await retry('the Fox Theatre')).reason, 'page-not-confirmed');
});

test('title and house stand in for a credit only when both are the show\'s own', async () => {
  const bmg = find('blue-man');
  assert.deepEqual(await filedTo(bmg, { page: 'Blue Man Group “A New Holiday Surprise” is on tour at the Fox Theatre, Atlanta.' }), [], 'another house');
  assert.deepEqual(await filedTo(bmg, { page: 'Blue Man Group is at the Lunt-Fontanne Theatre.' }), [], 'main title alone');
  const bmgOpts = { nowMs: Date.parse('2026-11-18'), headline: bmg.headline };
  const says = (text) => helpers.pageConfirmsShow(text, bmg.show, bmgOpts);
  const T = 'Blue Man Group “A New Holiday Surprise”';
  const H = 'the Lunt-Fontanne Theatre';
  for (const ok of [`${T} opened last night at ${H}.`, `${T} runs from November 12 at ${H}.`, `${T} is at ${H}. They have been touring for years.`,
    `${T} is at ${H}, where it runs through January 3.`, `${T} opened at ${H} in 2026.`, `${T} opened at ${H} before a packed house.`,
    `${T} opened at ${H} in December 2026.`,
    `${T} (${H}) is very funny.`, `${T} (at ${H}) is very funny.`, `${T} is now playing on Broadway at ${H}.`, `Now at ${H}: ${T}.`, `${T} at ${H} is not to be missed.`, `${H.replace('the', 'The')} presents ${T}.`]) assert.equal(says(ok), true, ok);
  for (const no of [
    `${T} is at the Fox Theatre in Atlanta. The production previously played ${H} on Broadway.`,
    `${T} is at the Fox Theatre in Atlanta. It played ${H} in 2024.`,
    `${T} is in Atlanta after its Broadway engagement at the famous old and storied ${H}.`,
    `${T} is at the Fox Theatre. Unlike Wanted, now at ${H}.`,
    `${T} has launched its U.S. tour in Atlanta. New York saw it at ${H}.`,
    `${T} was at ${H} last year.`,
    `After a run at ${H}, ${T} is now at the Fox Theatre in Atlanta.`,
    `It previously played ${H}. ${T} is at the Fox Theatre.`,
    `${T} closed at ${H} in January 2024.`, `${T} was at ${H} in January 2024.`,
    `${T}, which debuted at ${H} two years ago, is now in Atlanta.`, `${T} has left ${H} for Boston.`,
    `${T} is at the Old Lunt-Fontanne Theatre.`,
    `${T} was at ${H} before moving to Boston.`, `${T} was at ${H} until last year.`, `${T} filled ${H} during the 2024 season.`,
    `${T} is no longer at ${H}.`, `${T} moves to ${H} next spring.`,
    `Hamlet is at ${H}, but ${T} is in Boston.`, `${T} is in Boston, Hamlet at ${H}.`, `${T} is not at ${H}.`,
    `${T} comes to Chicago direct from Broadway’s Lunt-Fontanne Theatre.`, `${T} finished its run at ${H}.`,
    `${T} first opened at ${H}.`, `${T} wowed crowds at ${H} in its original Broadway production.`, `${T} wowed crowds at ${H}.`,
    `${T} at ${H} in its original Broadway production.`, `${T} from Broadway’s Lunt-Fontanne Theatre.`,
    `It wowed crowds at ${H}, and ${T} is in Boston.`, `Crowds loved it at ${H}; ${T} is in Boston.`,
    `${T} opened at ${H} and is now playing in Boston.`,
    `${T} (Boston). Hamlet (at ${H}).`, `${T} (Boston), Hamlet (at ${H}).`, `${T} (Boston) at ${H}.`,
    `${T} is in Boston. Hamlet is at ${H}.`, `Hamlet is at ${H}. ${T} opened in Boston.`,
  ]) assert.equal(says(no), false, no);
  // Two sentences or two clauses never pair, whatever ends the first: a digit, a short word, a block's edge, a semicolon.
  for (const no of [
    `${T} opens May 3. At ${H}, Hamlet is running.`, `${T} is on. At ${H}, Hamlet is running.`,
    `${T} is now playing; at ${H}, a revival opens.`, `${T} is now playing: at ${H}, a revival opens.`, `${T} is now playing — at ${H}, a revival opens.`,
    `${T} is now playing - at ${H}, a revival opens.`, `Hamlet is at ${H}; ${T} is in Boston.`, `Hamlet is at ${H} — ${T} is in Boston.`,
  ]) assert.equal(says(no), false, no);
  const saysHtml = (html) => says(helpers.pageText(html));
  assert.equal(saysHtml(`<h1>${T}</h1><p>At ${H}, Hamlet is running.</p>`), false, 'heading, then another show');
  assert.equal(saysHtml(`<ul><li>Now at ${H}</li><li>presents</li><li>${T}</li></ul>`), false, 'list items');
  assert.equal(saysHtml(`<p>${T} is at\n <a href="/x">${H}</a>.</p>`), true, 'a link and a line break inside one sentence');
  // No dates on file: a year before the page's own still means an earlier run.
  const undated = { ...bmg.show, previewsStartDate: null, openingDate: null };
  assert.equal(helpers.pageConfirmsShow(`${T} opened at ${H} in 2024.`, undated, bmgOpts), false, 'no dates, past year');
  assert.equal(helpers.pageConfirmsShow(`${T} opened at ${H} in 2026.`, undated, bmgOpts), true, 'no dates, this year');
  // A short form is not the end of a sentence, and a colon inside a title is not a clause.
  const anns = row('hamlet-the-return-off-broadway-2026', 'Hamlet: The Return', "St. Ann's Warehouse", '2026-11-05', '2026-11-12', people('A Performer'));
  assert.equal(helpers.pageConfirmsShow("Hamlet: The Return is now at St. Ann's Warehouse.", anns, { nowMs: Date.parse('2026-11-13'), headline: 'Review: Hamlet: The Return Is Fun' }), true);
  // The house is read outside the title, and "(The Old Vic)" is the house "The Old Vic".
  const page = (text, title, venue) => helpers.pageConfirmsShow(text, row('x-off-broadway-2026', title, venue, '2026-11-05', '2026-11-12', people('A Performer')), { nowMs: Date.parse('2026-11-13'), headline: `Review: ${title}` });
  assert.equal(page('The Ghosts of the Kit Kat Club is playing in Boston.', 'The Ghosts of the Kit Kat Club', 'Kit Kat Club'), false, 'house only inside the title');
  assert.equal(page('The Ghosts of the Kit Kat Club is playing at the Kit Kat Club.', 'The Ghosts of the Kit Kat Club', 'Kit Kat Club'), true);
  assert.equal(page('The Long Way Home (The Old Vic) is fun.', 'The Long Way Home', 'The Old Vic'), true);
  assert.equal(page('The Long Way Home (at The Old Vic) is fun.', 'The Long Way Home', 'The Old Vic'), true);
  // New York reviews of A Christmas Carol name the Old Vic, whose own staging was running in London (14 stored reviews).
  const london = row('a-christmas-carol-west-end-2026', 'A Christmas Carol', 'The Old Vic', '2026-11-14', '2026-11-25', people('Somebody Else'), { category: 'west-end', market: 'west-end' });
  const newYork = row('a-christmas-carol-off-broadway-2026', 'A Christmas Carol', 'PAC NYC', '2026-11-20', '2026-12-01', people('A Performer'));
  const text = 'A Christmas Carol is at The Old Vic, and also at PAC NYC.';
  const opts = { nowMs: Date.parse('2026-12-02'), headline: 'Review: A Christmas Carol Returns' };
  assert.equal(helpers.pageConfirmsShow(text, london, opts), true, 'title, house and headline alone would pass');
  assert.equal(helpers.pageConfirmsShow(text, london, { ...opts, otherShows: [newYork] }), false, 'same title running elsewhere');
  const dickens = { ...newYork, title: 'Charles Dickens’ A Christmas Carol' };
  assert.equal(helpers.pageConfirmsShow(text, london, { ...opts, otherShows: [dickens] }), false, 'the same title inside a longer one');
  // A title holding a time word is not a time word.
  const bridge = find('a-view');
  assert.equal(helpers.pageConfirmsShow('A View from the Bridge at La MaMa Experimental Theatre Club is strong.', bridge.show, { nowMs: Date.parse('2026-12-14'), headline: 'Review: A View from the Bridge Is Back' }), true);
  assert.equal(helpers.pageConfirmsShow(text, london, { ...opts, headline: '' }), false, 'no headline, no stand-in');
});

test('typed formatting tags are dropped from every feed title, other angle brackets are kept', () => {
  const { stripTypedTags } = require('./text-cleaning.js');
  assert.equal(stripTypedTags('In <I>A View</I> <span class="x">now</span>'), 'In A View now');
  assert.equal(stripTypedTags('I <3 New York, a < b'), 'I <3 New York, a < b');
  const xml = '<rss><item><title>Review: &lt;em&gt;Wild Rose&lt;/em&gt; Blooms</title><link>https://x.com/a</link></item></rss>';
  assert.equal(helpers.parseRssFeed(xml, new Date(0))[0].headline, 'Review: Wild Rose Blooms');
});

/** First-pass misses the grader counts when the sweep added this file. */
function missesFor(c, file, at) {
  const path = `${c.show.id}/theatermania--x.json`;
  return og.firstPassMisses([og.gradeOpening({
    show: { ...c.show, status: 'open' },
    files: [{ _file: path, outletId: 'theatermania', contentTier: 'complete', fullText: 'A thoughtful and well acted evening at the theatre. '.repeat(30), ...file }],
    commits: [{ sha: '76557237aa', at, author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com', subject: 'ingest: audit-aggregator-gap auto-ingested review-texts', files: [path], added: [path], deleted: [] }],
    firstPassOutlets: new Set(['theatermania']), nowMs: Date.parse(at) + 14 * 24 * HOUR,
  })]).length;
}

test('a sweep that beats the hourly read by minutes is no miss; one hours later still is', () => {
  const { extractPublishedAt } = require('./article-extractor.js');
  for (const c of CASES.filter((x) => x.sweptAt)) {
    const posted = extractPublishedAt(`<html><head><meta property="article:published_time" content="${c.posted.replace('Z', '+00:00')}" /></head></html>`, `https://www.theatermania.com/news/${c.slug}/`);
    assert.equal(Date.parse(posted), Date.parse(c.posted), 'TheaterMania prints its post time');
    const file = { publishDate: c.posted.slice(0, 10), pagePublishedAt: posted };
    assert.equal(missesFor(c, { ...file, firstSeenAt: c.sweptAt }, new Date(Date.parse(c.sweptAt) + 5 * 60e3).toISOString()), 0, c.show.id);
    const late = Date.parse(c.posted) + 9 * HOUR;
    assert.equal(missesFor(c, { ...file, firstSeenAt: new Date(late).toISOString() }, new Date(late + 5 * 60e3).toISOString()), 1, `${c.show.id} found 9h later`);
  }
});

test('Specimen: the July news post the sweep filed and we rejected is not a lost review (TheaterMania never reviewed it)', () => {
  const c = { show: row('specimen-off-broadway-2026', 'Specimen', 'Axis Theatre', '2026-10-28', '2026-10-30') };
  const seen = '2026-10-31T10:10:52Z';
  const url = 'https://www.theatermania.com/news/axis-theatre-companys-specimen-will-return-for-an-encore-engagement_1847152/';
  assert.equal(missesFor(c, { url, publishDate: '2026-07-27', contentTier: 'invalid', wrongProduction: true, firstSeenAt: seen }, '2026-10-31T10:22:02Z'), 0);
  assert.equal(missesFor(c, { publishDate: '2026-10-31', firstSeenAt: seen }, '2026-10-31T10:22:02Z'), 1, 'a live review would count');
});

test('a house the show has since left does not confirm, and a page of empty blocks does not hang the split', () => {
  const show = row('blue-man-group-off-broadway-2026', 'The Long Way Home', 'Lunt-Fontanne Theatre', '2026-11-05', '2026-11-12', people('A Performer'));
  const opts = { nowMs: Date.parse('2026-11-13'), headline: 'Review: The Long Way Home' };
  const T = 'The Long Way Home';
  const H = 'the Lunt-Fontanne Theatre';
  for (const text of [`${T} opened at ${H} and is currently in Boston.`, `${T} opened at ${H} and now plays Boston.`, `${T} opened at ${H}, and Boston now has it.`, `Now in Boston, a hit on Broadway at ${H}: ${T}.`]) {
    assert.equal(helpers.pageConfirmsShow(text, show, opts), false, text);
  }
  assert.equal(helpers.pageConfirmsShow(`${T} is now playing at ${H}.`, show, opts), true);
  const started = Date.now();
  helpers.pageConfirmsShow(helpers.pageText(`<p>${T} at ${H}.</p>${'<div> </div>\n'.repeat(5000)}`), show, opts);
  helpers.pageConfirmsShow(helpers.pageText(`${T} is here.${' '.repeat(100000)}x`), show, opts);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});
