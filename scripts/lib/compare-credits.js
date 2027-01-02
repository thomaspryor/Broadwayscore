/**
 * Pure decisions for /compare/[shows] (BRO-10477).
 */

/**
 * "Director & Choreographer" -> ["Director", "Choreographer"]; "Co-Director" -> ["Director"].
 * "Music Direction" and "Movement Director" stay whole, so they match neither Music nor Director.
 */
function roleParts(role) {
  return String(role || '').split(/\s*(?:&|,|\/|\band\b)\s*/i).map((r) => r.replace(/^co-/i, ''));
}

/** Every person credited in any of `roles` (alone or combined), once each, in billing order. */
function creditsForRoles(creativeTeam, roles) {
  const names = new Set((creativeTeam || []).map((m) => m.name));
  // "Max Martin and Friends" beside "Max Martin" is one credit written twice.
  const seen = new Set([...names].filter((n) => names.has(String(n).replace(/ and friends$/i, '')) && / and friends$/i.test(n)));
  return (creativeTeam || []).filter((m) => {
    if (![m.role, ...roleParts(m.role)].some((r) => roles.includes(r)) || seen.has(m.name)) return false;
    seen.add(m.name);
    return true;
  });
}

/**
 * Who wrote the script. A musical adapted from a film can carry the film's writers as "Playwright" beside the real
 * "Book" credit (Moulin Rouge!); on a play, "Book" beside a playwright is the author of the source book (The Lifespan
 * of a Fact). So each kind of show trusts its own credit first.
 */
function writerCredits(creativeTeam, type) {
  const book = creditsForRoles(creativeTeam, ['Book', 'Written By', 'Writer']);
  const play = creditsForRoles(creativeTeam, ['Playwright', 'Written By', 'Writer']);
  const [first, second] = type === 'musical' ? [book, play] : [play, book];
  return first.length ? first : second;
}

/**
 * Other curated comparisons to link from a compare page: pairs sharing one of its
 * two shows first, then other pairs, so the heading never sits over no comparisons.
 * @param {[string,string][]} pairs curated [slugA, slugB] pairs
 * @param {string[]} current the two slugs of this page
 * @param {number} limit
 */
function relatedComparisonPairs(pairs, current, limit = 4) {
  const here = new Set(current);
  const others = pairs.filter(([a, b]) => !(here.has(a) && here.has(b)));
  const shares = ([a, b]) => here.has(a) || here.has(b);
  return [...others.filter(shares), ...others.filter((p) => !shares(p))].slice(0, limit);
}

module.exports = { creditsForRoles, writerCredits, relatedComparisonPairs };
