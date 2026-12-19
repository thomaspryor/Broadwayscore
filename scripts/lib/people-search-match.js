/**
 * Critic and publication matching for the header search (BRO-9577).
 *
 * The header search finds shows first (scripts/lib/show-search-match.js); this
 * adds the critic pages (/critics/<slug>) and publication pages
 * (/critics/outlets/<slug>) under their own headings. Pure functions, no I/O:
 * the component and tests both require() this file.
 *
 * Index rows (public/data/header-search-people.json, built by
 * scripts/lib/header-search-people.js (called from
 * scripts/generate-critics-mobile.js)):
 *   critics:  [name, slug, primaryOutlet, reviewCount]
 *   outlets:  [name, slug, reviewCount]
 */

const { normalizeSearchText } = require('./show-search-match');

// A critic or outlet needs a longer query than a title: "al" would hit
// hundreds of names.
const MIN_PEOPLE_QUERY = 3;
const MAX_CRITIC_RESULTS = 3;
const MAX_OUTLET_RESULTS = 2;

function words(s) {
  return (s || '').split(/[\s\-.,'’]+/).map(normalizeSearchText).filter(Boolean);
}

/** 0 = best. Infinity = no match. */
function rank(name, query) {
  const q = normalizeSearchText(query);
  if (q.length < MIN_PEOPLE_QUERY) return Infinity;
  const n = normalizeSearchText(name);
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  const ws = words(name);
  if (ws.some(w => w.startsWith(q))) return 2;
  // Inside a word always counts. Across a word break only when the query itself
  // has a break ("jesse gr"): normalizing drops spaces, so "ewy" would
  // otherwise match "New York Times".
  if (ws.some(w => w.includes(q))) return 3;
  if (/[\s\-.,'’]/.test(query.trim()) && n.includes(q)) return 3;
  return Infinity;
}

function pick(rows, query, nameOf, countOf, limit) {
  const hits = [];
  for (const row of rows) {
    const r = rank(nameOf(row), query);
    if (r !== Infinity) hits.push({ row, r });
  }
  // Better match first, then the busier page; sort is stable for equal keys.
  hits.sort((a, b) => a.r - b.r || countOf(b.row) - countOf(a.row));
  return hits.slice(0, limit).map(h => h.row);
}

/**
 * @param {{critics?: Array, outlets?: Array}} people  the people index
 * @returns {{critics: Array, outlets: Array}} matching rows, best first
 */
function matchPeople(people, query) {
  if (!people || typeof query !== 'string') return { critics: [], outlets: [] };
  return {
    critics: pick(people.critics || [], query, r => r[0], r => r[3] || 0, MAX_CRITIC_RESULTS),
    outlets: pick(people.outlets || [], query, r => r[0], r => r[2] || 0, MAX_OUTLET_RESULTS),
  };
}

/**
 * True when the query names a critic or publication: some name equals it,
 * starts with it, or has a word starting with it (rank 0 to 2). A weak
 * in-the-middle hit (rank 3) is not "the user typed this person".
 */
function hasStrongPeopleMatch(people, query) {
  if (!people || typeof query !== 'string') return false;
  return (people.critics || []).some(r => rank(r[0], query) <= 2)
    || (people.outlets || []).some(r => rank(r[0], query) <= 2);
}

/**
 * True when the whole query is a matched critic's or publication's full name
 * ("new york times", "jesse green"), ignoring a leading "the", and no show
 * title is that same text. Word-level show matches ("New York" in a title)
 * must not bury the publication the reader typed out in full (BRO-9577).
 */
const stripThe = s => normalizeSearchText(String(s).trim().replace(/^the\s+/i, ''));
function queryNamesPerson(matched, query, shows = []) {
  if (!matched || typeof query !== 'string') return false;
  const q = stripThe(query);
  if (q.length < MIN_PEOPLE_QUERY) return false;
  if (shows.some(s => s && stripThe(s.title || '') === q)) return false;
  return [...(matched.critics || []), ...(matched.outlets || [])].some(r => stripThe(r[0]) === q);
}

module.exports = { matchPeople, hasStrongPeopleMatch, queryNamesPerson, rank, MIN_PEOPLE_QUERY, MAX_CRITIC_RESULTS, MAX_OUTLET_RESULTS };
