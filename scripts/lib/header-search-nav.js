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

/** Render order = keyboard order: shows, then critics, then publications. */
function buildNavItems(visibleShows, people) {
  return [
    ...visibleShows.map(s => ({ key: `s:${s.id}`, href: `/show/${s.slug}`, kind: 'show', slug: s.slug })),
    ...people.critics.map(c => ({ key: `c:${c[1]}`, href: `/critics/${c[1]}`, kind: 'critic', slug: c[1] })),
    ...people.outlets.map(o => ({ key: `o:${o[1]}`, href: `/critics/outlets/${o[1]}`, kind: 'outlet', slug: o[1] })),
  ];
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

module.exports = { FUZZY_SHOWS_WITH_PEOPLE, visibleShowsFor, buildNavItems, defaultEnterIndex };
