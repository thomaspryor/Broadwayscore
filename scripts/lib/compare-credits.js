/**
 * Pure decisions for /compare/[shows] (BRO-10477).
 */

/** Every person credited in any of `roles`, once each, in billing order. */
function creditsForRoles(creativeTeam, roles) {
  const seen = new Set();
  return (creativeTeam || []).filter((m) => {
    if (!roles.includes(m.role) || seen.has(m.name)) return false;
    seen.add(m.name);
    return true;
  });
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

module.exports = { creditsForRoles, relatedComparisonPairs };
