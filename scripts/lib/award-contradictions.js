'use strict';
/**
 * Credits in awards.json that the award body's own list contradicts.
 *
 * awards.json began as hand-typed notes, and the refresh only ever added to them, so
 * a wrong note stayed for good: Sweeney Todd (2023) was credited with the Outer Critics
 * Circle award Some Like It Hot won. Where our source names the winner of a category
 * for a node's season, that list is the whole truth for that season (BRO-10106).
 */

const { canonicalizeAwardCategory } = require('./award-category-canonical');

/** The later all-gender award that replaced "Actor/Actress", for matching a note against a year that has only that. */
const withoutGender = (category) => category.replace(/\b(?:Actor|Actress)\b/, 'Performance').replace(/\bPerformer\b/, 'Performance').replace(/^Outstanding Performance\b/, 'Outstanding Lead Performance');

/**
 * Removes contradicted credits from one ceremony's nodes, in place. A win goes when
 * the source names someone else for that category and season. Nominee lists are often
 * partial, so a nomination goes only when the whole node belongs to another production.
 * @param {Record<string, object>} awardsShows
 * @param {string} key ceremony key
 * @param {Record<string, Array<{year: number, winner?: string}>>} source
 * @param {{ credited: Set<string>, won: Set<string>, otherProductions: (id: string, season: string) => boolean }} found
 *   credited and won hold "showId|category" pairs the source supports in any year
 * @returns {string[]} what was removed
 */
function dropContradicted(awardsShows, key, source, { credited, won, otherProductions }) {
  const known = new Set(); // "category|year" whose winner the source names
  for (const [raw, years] of Object.entries(source)) {
    const category = canonicalizeAwardCategory(key, raw);
    for (const y of years) {
      if (!y.winner && !(y.winners || []).length) continue;
      known.add(`${category}|${y.year}`).add(`${withoutGender(category)}|${y.year}`);
    }
  }
  const removed = [];
  for (const [id, show] of Object.entries(awardsShows)) {
    const node = show && show[key];
    if (!node || !node.season) continue;
    const year = Number(node.season.slice(0, 4)) + 1;
    const other = otherProductions(id, node.season);
    const wins = (node.wins || []).filter((raw) => {
      const c = canonicalizeAwardCategory(key, raw);
      return !won.has(`${id}|${c}`) && (other || known.has(`${c}|${year}`) || known.has(`${withoutGender(c)}|${year}`));
    });
    const noms = other ? (node.nominatedFor || []).filter((c) => !credited.has(`${id}|${canonicalizeAwardCategory(key, c)}`)) : [];
    if (!wins.length && !noms.length) continue;
    node.wins = (node.wins || []).filter((c) => !wins.includes(c));
    node.nominatedFor = (node.nominatedFor || []).filter((c) => !noms.includes(c));
    if (node.winnerNames) {
      for (const c of wins) delete node.winnerNames[c];
      if (!Object.keys(node.winnerNames).length) delete node.winnerNames;
    }
    if (!node.wins.length && !node.nominatedFor.length) delete show[key];
    removed.push(...wins.map((c) => `${id} ${year} won ${c}`), ...noms.map((c) => `${id} ${year} nominated ${c}`));
  }
  return removed;
}

module.exports = { dropContradicted };
