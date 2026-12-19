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
  assert.match(src, /people-search-match/);
  assert.match(src, /header-search-nav/);
  assert.match(src, /matchPeople\(people, deferredQuery\)/);
  assert.match(src, /buildNavItems\(/);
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

test('Enter with nothing highlighted goes to the person when shows are only fuzzy guesses', () => {
  const items = nav.buildNavItems(nav.visibleShowsFor(shows, false, true), oneCritic);
  assert.equal(items[nav.defaultEnterIndex(items, false)].href, '/critics/jesse-green');
  // confident show match keeps the first show
  const confident = nav.buildNavItems(nav.visibleShowsFor(shows, true, true), oneCritic);
  assert.equal(confident[nav.defaultEnterIndex(confident, true)].href, '/show/s-a');
  // no people: first show even when fuzzy
  const showsOnly = nav.buildNavItems(shows, { critics: [], outlets: [] });
  assert.equal(showsOnly[nav.defaultEnterIndex(showsOnly, false)].href, '/show/s-a');
  assert.equal(nav.defaultEnterIndex([], false), -1);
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
  // The component feeds it into the confident flag that caps shows and picks Enter.
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../../src/components/HeaderSearch.tsx'), 'utf8');
  assert.match(src, /!!filteredShows\.confident && !queryNamesPerson\(/);
});
