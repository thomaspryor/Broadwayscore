import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { matchBroadwayComToShows, laterProductions, ratingBelongsToLater, pageSlugs } = require('./broadway-com-audience-match');

const billy = {
  id: 'billy-crystal-860-2026', title: 'Billy Crystal 860', akaTitles: ['860'],
  category: 'broadway', previewsStartDate: '2026-10-01', openingDate: '2026-10-21',
};
const listing = { title: '860', slug: '860', url: 'https://www.broadway.com/shows/860/' };

test('BRO-5950: the live Broadway.com title 860 attaches to Billy Crystal', () => {
  const matches = matchBroadwayComToShows([listing], [billy]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].show.id, billy.id);
  assert.equal(matches[0].confidence, 'override');
  assert.equal(matches[0].bc.url, listing.url);
});

test('860 override never attaches to another production when its target is absent', () => {
  for (const category of ['off-broadway', 'west-end', 'tour', 'regional']) {
    const other = { ...billy, id: `other-${category}`, category };
    assert.deepEqual(matchBroadwayComToShows([listing], [other]), []);
  }
});

test('the source-specific override does not enable venue-free aliases generally', () => {
  const other = { id: 'other', title: 'Another Press Title', akaTitles: ['Bare Alias'], category: 'broadway' };
  assert.deepEqual(matchBroadwayComToShows([{ title: 'Bare Alias' }], [other]), []);
});

test('existing overrides, exact titles, and subtitle prefixes still attach', () => {
  const shows = [
    { id: 'wanted-2022', title: 'Wanted', akaTitles: ['Gun & Powder'], category: 'broadway' },
    { id: 'hamilton-2015', title: 'Hamilton', category: 'broadway' },
    { id: 'sunset-boulevard-2024', title: 'Sunset Boulevard', category: 'broadway' },
    { id: 'operation-mincemeat-2025', title: 'Operation Mincemeat', category: 'broadway' },
  ];
  const matches = matchBroadwayComToShows([
    { title: 'Wanted' }, { title: 'Hamilton' }, { title: 'Sunset Blvd.' },
    { title: 'Operation Mincemeat: A New Musical' },
  ], shows);
  assert.deepEqual(matches.map(m => [m.show.id, m.confidence]), [
    ['wanted-2022', 'exact'], ['hamilton-2015', 'exact'],
    ['sunset-boulevard-2024', 'override'], ['operation-mincemeat-2025', 'prefix'],
  ]);
});

test('exact titles still prefer the newest started Broadway production', () => {
  const base = { title: 'A Revival', category: 'broadway', openingDate: '2000-01-01' };
  const shows = [
    { ...base, id: 'old' },
    { ...base, id: 'recent', openingDate: '2001-01-01' },
    { ...base, id: 'future', openingDate: '2099-01-01' },
    { ...base, id: 'london', category: 'west-end', openingDate: '2002-01-01' },
  ];
  const matches = matchBroadwayComToShows([{ title: base.title }], shows);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].show.id, 'recent');
});

// BRO-10182: one Broadway.com page per title, so its rating belongs to the latest production.
const play = (id, title, start, closingDate, category = 'broadway') => ({ id, title, category, openingDate: start, closingDate });
const rated = (counts) => Object.fromEntries(Object.entries(counts).map(([id, reviewCount]) => [id, { sources: { broadwayCom: { score: 96, reviewCount } } }]));
const verdict = (show, all, buzz) => ratingBelongsToLater(show, buzz[show.id].sources.broadwayCom, laterProductions(show, all, '2026-12-29'), buzz);

test('an old production does not keep the rating of a later one', () => {
  const all = [play('salesman-1984', 'Death of a Salesman', '1984-03-29', '1984-11-18'), play('salesman-2022', 'Death of a Salesman', '2022-10-09', '2023-01-15'), play('salesman-2026', 'Death of a Salesman', '2026-04-09', '2026-08-09')];
  const buzz = rated({ 'salesman-1984': 414, 'salesman-2022': 414, 'salesman-2026': 414 });
  assert.deepEqual(all.map((s) => verdict(s, all, buzz)), [true, true, false]);
});

test('a run rated before its successor began keeps its own rating', () => {
  const all = [play('cities-2011', 'Other Desert Cities', '2011-11-03', '2012-06-17'), play('cities-2026', 'Other Desert Cities', '2026-10-15', null)];
  assert.equal(verdict(all[0], all, rated({ 'cities-2011': 51, 'cities-2026': 131 })), false);
  assert.equal(verdict(all[0], all, rated({ 'cities-2011': 131, 'cities-2026': 131 })), true);
});

test('productions still to come, tours and London runs take nothing from a Broadway show', () => {
  const show = play('heart-2020', 'The Heart', '2020-01-01', '2020-03-01');
  const all = [show, play('heart-2027', 'The Heart', '2027-03-01', null), play('heart-tour', 'The Heart', '2024-01-01', null, 'tour'), play('heart-we', 'The Heart', '2024-01-01', null, 'west-end')];
  assert.deepEqual(laterProductions(show, all, '2026-12-29'), []);
});

test("the listing's Joe Turner goes to the latest production", () => {
  const all = [play('joe-2009', "Joe Turner's Come and Gone", '2009-04-16', '2009-06-14'), play('joe-2026', "Joe Turner's Come and Gone", '2026-04-25', '2026-08-02')];
  assert.equal(matchBroadwayComToShows([{ title: "Joe Turner's Come and Gone", slug: 'x', url: 'x' }], all)[0].show.id, 'joe-2026');
});

test('a page moves to the Off-Broadway run once the Broadway one has closed, not before', () => {
  const bway = { ...play('shop-2003', 'Little Shop of Horrors', '2003-10-02', '2004-08-22'), status: 'closed' };
  const off = { ...play('shop-off-2019', 'Little Shop of Horrors', '2019-10-17', null, 'off-broadway'), status: 'open' };
  const listed = [{ title: 'Little Shop of Horrors', slug: 'x', url: 'x' }];
  assert.equal(matchBroadwayComToShows(listed, [bway, off])[0].show.id, 'shop-off-2019');
  assert.equal(matchBroadwayComToShows(listed, [{ ...bway, status: 'open', closingDate: null }, off])[0].show.id, 'shop-2003');
});

test('missing dates or counts never cost a show its rating', () => {
  const undated = play('x', 'X', null, null);
  assert.deepEqual(laterProductions(undated, [undated, play('x-1984', 'X', '1984-01-01', '1984-02-01')], '2026-12-29'), []);
  const all = [play('y-2015', 'Y', '2015-01-01', '2016-01-01'), play('y-2026', 'Y', '2026-05-01', null)];
  assert.equal(ratingBelongsToLater(all[0], { score: 90 }, [all[1]], {}), false);
});

test("a longer title is not looked up at another show's page", () => {
  assert.deepEqual(pageSlugs('The Great Gatsby: The Immersive Show', new Set(['the-great-gatsby'])), ['the-great-gatsby-the-immersive-show', 'the-great-gatsby-the']);
  assert.ok(pageSlugs('A Wonderful World: The Louis Armstrong Musical', new Set()).includes('a-wonderful-world'));
});
