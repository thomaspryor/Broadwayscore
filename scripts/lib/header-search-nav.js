/**
 * Result ordering and keyboard targets for the header search (BRO-9577).
 * Pure functions: HeaderSearch.tsx and the unit test both require() this file.
 */

// Shows that are only Fuse's fuzzy guesses must not bury a critic or
// publication the query names: cap them at this many when people matched.
const FUZZY_SHOWS_WITH_PEOPLE = 3;

/** Shows to render. Confident show matches are never trimmed. */
function visibleShowsFor(filteredShows, confident, hasPeople) {
  return hasPeople && !confident ? filteredShows.slice(0, FUZZY_SHOWS_WITH_PEOPLE) : filteredShows;
}

/**
 * Whether the critic and publication group leads the list. It does when the
 * query names a critic or publication (strong match) and the shows are only
 * Fuse's fuzzy guesses: "Vulture" must not sit under three "...vertures".
 * A confident show match (title, cast, venue or typo fix) always leads, so
 * "Hamilton" still opens with the show.
 */
function peopleLead(confident, strongPeople) {
  return !!strongPeople && !confident;
}

/**
 * Render order = keyboard order: shows, then critics, then publications; or
 * critics, publications, then shows when peopleFirst.
 */
function buildNavItems(visibleShows, people, peopleFirst = false, outletsFirst = false) {
  const shows = visibleShows.map(s => ({ key: `s:${s.id}`, href: `/show/${s.slug}`, kind: 'show', slug: s.slug }));
  const critics = people.critics.map(c => ({ key: `c:${c[1]}`, href: `/critics/${c[1]}`, kind: 'critic', slug: c[1] }));
  const outlets = people.outlets.map(o => ({ key: `o:${o[1]}`, href: `/critics/outlets/${o[1]}`, kind: 'outlet', slug: o[1] }));
  const ppl = outletsFirst ? [...outlets, ...critics] : [...critics, ...outlets];
  return peopleFirst ? [...ppl, ...shows] : [...shows, ...ppl];
}

/**
 * Where Enter goes when nothing is highlighted: the first rendered row. The
 * order already puts the group the query names first (see composeResults), so
 * Enter and the top of the list always agree.
 */
function defaultEnterIndex(navItems) {
  return navItems.length === 0 ? -1 : 0;
}

const { matchPeople, hasStrongPeopleMatch, queryNamesPerson, rank } = require('./people-search-match');
const { normalizeSearchText } = require('./show-search-match');

/**
 * Everything the header search renders, from one place so the component and
 * the unit test run the same code: the capped shows, the matched critics and
 * publications, which group leads, and the flat keyboard list in render order.
 * @param {object[]} filteredShows  mergeSearchResults output
 * @param {boolean} confident       its .confident flag
 * @param {object|null} people      the people index (null until loaded)
 * @param {string} query
 */
function composeResults(filteredShows, confident, people, query) {
  const matched = people ? matchPeople(people, query) : { critics: [], outlets: [] };
  const peopleCount = matched.critics.length + matched.outlets.length;
  const hasPeople = peopleCount > 0;
  // A query that spells out a person's whole name ("new york times", "the new
  // york times") names them even when show words matched confidently.
  const namesPerson = queryNamesPerson(matched, query, filteredShows);
  const visibleShows = visibleShowsFor(filteredShows, confident && !namesPerson, hasPeople);
  const best = rows => rows.reduce((m, r) => Math.min(m, rank(r[0], query)), Infinity);
  const criticBest = best(matched.critics);
  const outletBest = best(matched.outlets);
  // The better-matching type leads inside the group: an exact publication
  // "Vulture" goes above a critic "Anna Vulture".
  const outletsFirst = outletBest < criticBest;
  // A critic or publication named exactly leads even over confident show hits
  // ("Times" substring titles), unless a show is titled exactly that.
  const q = normalizeSearchText(query);
  const exactPeople = criticBest === 0 || outletBest === 0;
  const exactShow = filteredShows.some(s => normalizeSearchText(s.title) === q);
  const peopleFirst = hasPeople && (
    namesPerson || peopleLead(confident, !!people && hasStrongPeopleMatch(people, query)) || (exactPeople && !exactShow)
  );
  return {
    outletsFirst,
    matchedPeople: matched,
    hasPeople,
    peopleFirst,
    peopleCount,
    visibleShows,
    navItems: buildNavItems(visibleShows, matched, peopleFirst, outletsFirst),
  };
}

module.exports = { composeResults, FUZZY_SHOWS_WITH_PEOPLE, visibleShowsFor, peopleLead, buildNavItems, defaultEnterIndex };
