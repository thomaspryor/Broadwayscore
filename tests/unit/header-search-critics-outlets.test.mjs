// BRO-9577: the header search also finds critic and publication pages.
// require()s the real matcher and the real generator's index builder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { matchPeople, queryNamesPerson, MAX_CRITIC_RESULTS, MAX_OUTLET_RESULTS } = require('../../scripts/lib/people-search-match.js');
const { buildPeopleIndex } = require('../../scripts/lib/header-search-people.js');

const people = buildPeopleIndex(
  [
    { name: 'Jesse Green', slug: 'jesse-green', primaryOutlet: 'The New York Times', reviewCount: 400 },
    { name: 'Jesse Greenberg', slug: 'jesse-greenberg', primaryOutlet: 'Blog', reviewCount: 3 },
    { name: 'Adam Feldman', slug: 'adam-feldman', primaryOutlet: 'Time Out New York', reviewCount: 500 },
    { name: 'Zoë Müller', slug: 'zoe-muller', primaryOutlet: 'Vulture', reviewCount: 9 },
    { name: 'No Reviews', slug: 'no-reviews', primaryOutlet: 'X', reviewCount: 0 },
  ],
  [
    { name: 'Vulture', slug: 'vulture', reviewCount: 800 },
    { name: 'The New York Times', slug: 'new-york-times', reviewCount: 2000 },
    { name: 'Time Out New York', slug: 'time-out-new-york', reviewCount: 900 },
  ],
);

test('a critic name finds the critic with the page slug', () => {
  const { critics, outlets } = matchPeople(people, 'Jesse Green');
  assert.equal(critics[0][1], 'jesse-green');
  assert.equal(outlets.length, 0);
});

test('exact name outranks a longer name that merely contains it', () => {
  const { critics } = matchPeople(people, 'jesse green');
  assert.deepEqual(critics.map(c => c[1]), ['jesse-green', 'jesse-greenberg']);
});

test('a publication name finds the publication', () => {
  assert.equal(matchPeople(people, 'Vulture').outlets[0][1], 'vulture');
  assert.equal(matchPeople(people, 'new york times').outlets[0][1], 'new-york-times');
});

test('diacritics fold; last name alone matches', () => {
  assert.equal(matchPeople(people, 'zoe muller').critics[0][1], 'zoe-muller');
  assert.equal(matchPeople(people, 'feldman').critics[0][1], 'adam-feldman');
});

test('short queries and show-title queries return no people', () => {
  assert.deepEqual(matchPeople(people, 'je'), { critics: [], outlets: [] });
  assert.deepEqual(matchPeople(people, 'Hamilton'), { critics: [], outlets: [] });
  assert.deepEqual(matchPeople(null, 'Vulture'), { critics: [], outlets: [] });
});

test('zero-review pages are not indexed; results are capped', () => {
  assert.ok(!people.critics.some(c => c[1] === 'no-reviews'));
  const many = buildPeopleIndex(
    Array.from({ length: 10 }, (_, i) => ({ name: `Sam Reed${i}`, slug: `sam-reed${i}`, primaryOutlet: 'O', reviewCount: i + 1 })),
    Array.from({ length: 10 }, (_, i) => ({ name: `Daily Stage ${i}`, slug: `daily-stage-${i}`, reviewCount: i + 1 })),
  );
  const r = matchPeople(many, 'sam reed');
  assert.equal(r.critics.length, MAX_CRITIC_RESULTS);
  assert.equal(r.critics[0][1], 'sam-reed9'); // busiest first
  assert.equal(matchPeople(many, 'daily stage').outlets.length, MAX_OUTLET_RESULTS);
});

test('the header search component uses the real matcher and links the page routes', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '../../src/components/HeaderSearch.tsx'), 'utf8');
    assert.match(src, /header-search-nav/);
  assert.match(src, /composeResults\(/);
  assert.match(src, /usePeopleIndex\(/);
  assert.match(src, /defaultEnterIndex\(/);
});

// Real data (skipped where the private review data is absent): the two
// owner examples resolve against the generated index.
const indexPath = path.join(import.meta.dirname, '../../public/data/header-search-people.json');
test('real index: Jesse Green and Vulture resolve', { skip: !fs.existsSync(indexPath) }, () => {
  const real = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  assert.equal(matchPeople(real, 'Jesse Green').critics[0][0], 'Jesse Green');
  assert.equal(matchPeople(real, 'Vulture').outlets[0][0].toLowerCase().includes('vulture'), true);
});

// ---- review fixes (ship-check) ----
const nav = require('../../scripts/lib/header-search-nav.js');

test('a query does not match across a word break unless it has one', () => {
  assert.deepEqual(matchPeople(people, 'ewy').outlets, []);          // "New York" joined
  assert.deepEqual(matchPeople(people, 'outn').outlets, []);         // "Time Out New"
  assert.equal(matchPeople(people, 'out new').outlets[0][1], 'time-out-new-york');
  assert.equal(matchPeople(people, 'jesse gr').critics[0][1], 'jesse-green');
});

const shows = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, slug: `s-${id}` }));
const oneCritic = { critics: [['Jesse Green', 'jesse-green', 'NYT', 400]], outlets: [['Vulture', 'vulture', 800]] };

test('fuzzy-only shows are capped to 3 when people match; confident shows are not', () => {
  assert.equal(nav.visibleShowsFor(shows, false, true).length, 3);
  assert.equal(nav.visibleShowsFor(shows, true, true).length, 5);
  assert.equal(nav.visibleShowsFor(shows, false, false).length, 5);
});

test('nav order is shows, critics, publications and carries the right hrefs', () => {
  const items = nav.buildNavItems(shows.slice(0, 2), oneCritic);
  assert.deepEqual(items.map(i => i.href), ['/show/s-a', '/show/s-b', '/critics/jesse-green', '/critics/outlets/vulture']);
});

test('Enter with nothing highlighted opens the first rendered row', () => {
  const items = nav.buildNavItems(shows.slice(0, 2), oneCritic, true);
  assert.equal(items[nav.defaultEnterIndex(items)].href, '/critics/jesse-green'); // people lead
  const showsFirst = nav.buildNavItems(shows.slice(0, 2), oneCritic, false);
  assert.equal(showsFirst[nav.defaultEnterIndex(showsFirst)].href, '/show/s-a'); // weak people match stays below
  assert.equal(nav.defaultEnterIndex([]), -1);
});

// ---- ranking: the group the query names leads (parent request on BRO-9577) ----
// Runs the same code path as the component: Fuse + mergeSearchResults, the
// people matcher, then composeResults.
const Fuse = require('fuse.js');
const {
  mergeSearchResults, suggestCloseMatches, createSuggestionIndex, HEADER_FUSE_OPTIONS,
} = require('../../scripts/lib/show-search-match.js');

const mk = (id, title, extra = {}) => ({
  id, slug: id, title, venue: 'Some Theatre', status: 'closed', category: 'broadway', ...extra,
});
const catalog = [
  mk('hamilton', 'Hamilton', { status: 'open' }),
  mk('pacific-overtures-1976', 'Pacific Overtures'),
  mk('pacific-overtures-2004', 'Pacific Overtures'),
  mk('pacific-overtures-2017', 'Pacific Overtures'),
  mk('red-roses-green-gold', 'Red Roses, Green Gold'),
  mk('prelude-to-a-kiss', 'Prelude to a Kiss'),
  mk('on-golden-pond', 'On Golden Pond'),
  mk('hard-times', 'Hard Times'),
  mk('times-they-are-a-changin', "Twyla Tharp: The Times They Are A-Changin'"),
  mk('fleabag', 'Fleabag'),
];

function render(query) {
  const fuse = new Fuse(catalog, HEADER_FUSE_OPTIONS);
  const sugg = createSuggestionIndex(Fuse, catalog);
  const merged = mergeSearchResults(
    catalog, query, fuse.search(query, { limit: 8 }), 8,
    () => (query.trim().length >= 3 ? suggestCloseMatches(sugg, query, 3) : []),
  );
  return { merged, ...nav.composeResults(merged, !!merged.confident, people, query) };
}
const hrefs = r => r.navItems.map(i => i.href);

test('"Vulture": the publication leads, ahead of fuzzy Pacific Overtures', () => {
  const r = render('Vulture');
  assert.equal(r.peopleFirst, true);
  assert.equal(hrefs(r)[0], '/critics/outlets/vulture');
  assert.ok(r.visibleShows.length > 0, 'fuzzy shows are still listed, below the people');
  assert.equal(r.navItems.findIndex(i => i.kind === 'show') > 0, true);
});

test('"Jesse Green": the critic leads, ahead of fuzzy Green titles', () => {
  const r = render('Jesse Green');
  assert.equal(r.peopleFirst, true);
  assert.equal(hrefs(r)[0], '/critics/jesse-green');
  assert.ok(r.visibleShows.length > 0);
  assert.ok(r.navItems.findIndex(i => i.kind === 'show') > 0);
});

test('"Hamilton": the show still leads and no people appear', () => {
  const r = render('Hamilton');
  assert.equal(r.peopleFirst, false);
  assert.equal(hrefs(r)[0], '/show/hamilton');
  assert.equal(r.hasPeople, false);
});

test('"Times": shows with Times in the title keep leading; the publication follows', () => {
  const r = render('Times');
  assert.equal(r.merged.confident, true);
  assert.equal(r.peopleFirst, false);
  assert.equal(r.navItems[0].kind, 'show');
  assert.ok(hrefs(r).includes('/critics/outlets/new-york-times'));
});

test('a typo still finds its show first ("fleabg" -> Fleabag)', () => {
  const r = render('fleabg');
  assert.equal(hrefs(r)[0], '/show/fleabag');
  assert.equal(r.peopleFirst, false);
});

test('peopleLead and the keyboard default agree: Enter opens the lead row', () => {
  const r = render('Vulture');
  assert.equal(r.navItems[nav.defaultEnterIndex(r.navItems)].href, '/critics/outlets/vulture');
  assert.equal(nav.peopleLead(true, true), false);
  assert.equal(nav.peopleLead(false, false), false);
});

// A critic named like the publication must not outrank the exact publication.
const vulturePeople = {
  critics: [['Anna Vulture', 'anna-vulture', 'Blog', 50]],
  outlets: [['Vulture', 'vulture', 764]],
};
test('an exact publication leads a critic whose name only contains the query', () => {
  const r = nav.composeResults([], false, vulturePeople, 'Vulture');
  assert.equal(r.outletsFirst, true);
  assert.deepEqual(r.navItems.map(i => i.href), ['/critics/outlets/vulture', '/critics/anna-vulture']);
});

test('an exactly named publication leads confident show hits, unless a show has that exact title', () => {
  const vultureStreet = [mk('vulture-street', 'Vulture Street')];
  const r1 = nav.composeResults(vultureStreet, true, vulturePeople, 'Vulture');
  assert.equal(r1.peopleFirst, true);
  const exactShow = [mk('vulture', 'Vulture')];
  const r2 = nav.composeResults(exactShow, true, vulturePeople, 'Vulture');
  assert.equal(r2.peopleFirst, false);
  assert.equal(r2.navItems[0].href, '/show/vulture');
});

// ---- shared people-index loader: failure is retried, success is cached once ----
const { createPeopleLoader } = require('../../scripts/lib/people-index-loader.js');
const goodIndex = { critics: [['Jesse Green', 'jesse-green', 'NYT', 5]], outlets: [] };
const resp = (ok, body) => ({ ok, json: async () => body });

test('loader: a failed fetch is retried by the next load(), then cached', async () => {
  let calls = 0;
  const load = createPeopleLoader(async () => { calls++; if (calls === 1) throw new Error('network'); return resp(true, goodIndex); });
  assert.equal(await load(), null);          // first attempt fails
  assert.deepEqual(await load(), goodIndex); // retry succeeds
  await load(); await load();
  assert.equal(calls, 2);                    // cached after success
});

test('loader: 404 and malformed bodies are failures, concurrent callers share one request', async () => {
  let calls = 0;
  const bad = createPeopleLoader(async () => { calls++; return resp(false, null); });
  assert.equal(await bad(), null);
  const malformed = createPeopleLoader(async () => resp(true, { critics: 'x' }));
  assert.equal(await malformed(), null);
  let n = 0;
  const shared = createPeopleLoader(async () => { n++; return resp(true, goodIndex); });
  const [a, b] = await Promise.all([shared(), shared()]);
  assert.equal(a, b);
  assert.equal(n, 1);
});

test('a query spelling out a whole publication or critic name counts as naming them', () => {
  const nyt = matchPeople(people, 'new york times');
  assert.equal(queryNamesPerson(nyt, 'new york times'), true);
  assert.equal(queryNamesPerson(nyt, 'The New York Times'), true);
  assert.equal(queryNamesPerson(matchPeople(people, 'jesse green'), 'jesse green'), true);
  // Part of a name is not the whole name.
  assert.equal(queryNamesPerson(matchPeople(people, 'new york'), 'new york'), false);
  // A show with that exact title wins.
  assert.equal(queryNamesPerson(nyt, 'new york times', [{ title: 'The New York Times' }]), false);
  assert.equal(queryNamesPerson(matchPeople(people, 'zz'), 'zz'), false);
  // composeResults feeds it into the lead rule: even with confident show hits, the
  // spelled-out publication leads, shows are capped at 3 and Enter opens the publication.
  const nytShows = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, slug: `s-${id}`, title: `New York ${id}` }));
  const r = nav.composeResults(nytShows, true, people, 'new york times');
  assert.equal(r.peopleFirst, true);
  assert.equal(r.visibleShows.length, 3);
  assert.equal(r.navItems[nav.defaultEnterIndex(r.navItems)].href, '/critics/outlets/new-york-times');
});
