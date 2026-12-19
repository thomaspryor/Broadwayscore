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
function buildNavItems(visibleShows, people, peopleFirst = false) {
  const shows = visibleShows.map(s => ({ key: `s:${s.id}`, href: `/show/${s.slug}`, kind: 'show', slug: s.slug }));
  const ppl = [
    ...people.critics.map(c => ({ key: `c:${c[1]}`, href: `/critics/${c[1]}`, kind: 'critic', slug: c[1] })),
    ...people.outlets.map(o => ({ key: `o:${o[1]}`, href: `/critics/outlets/${o[1]}`, kind: 'outlet', slug: o[1] })),
  ];
  return peopleFirst ? [...ppl, ...shows] : [...shows, ...ppl];
}

/**
 * Where Enter goes when nothing is highlighted. Normally the first row. When
 * the shows are only fuzzy guesses and a critic or publication matched, the
 * query named the person, so Enter goes to the best person hit instead.
 */
function defaultEnterIndex(navItems, confident) {
  if (navItems.length === 0) return -1;
  if (!confident) {
    const i = navItems.findIndex(n => n.kind !== 'show');
    if (i >= 0) return i;
  }
  return 0;
}

const { matchPeople, hasStrongPeopleMatch } = require('./people-search-match');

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
  const visibleShows = visibleShowsFor(filteredShows, confident, hasPeople);
  const peopleFirst = hasPeople && peopleLead(confident, !!people && hasStrongPeopleMatch(people, query));
  return {
    matchedPeople: matched,
    hasPeople,
    peopleFirst,
    peopleCount,
    visibleShows,
    navItems: buildNavItems(visibleShows, matched, peopleFirst),
  };
}

module.exports = { composeResults, FUZZY_SHOWS_WITH_PEOPLE, visibleShowsFor, peopleLead, buildNavItems, defaultEnterIndex };
