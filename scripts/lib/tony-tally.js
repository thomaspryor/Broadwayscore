// The Tony numbers a page prints. awards.json lists one `nominatedFor` entry per
// NOMINATION, so a category appears twice when a show has two nominees in it
// (Hamilton: 3 Featured Actor entries, 16 nominations in 13 categories).
// Counting categories printed "11 wins of 13 noms" (BRO-10235). Count
// nominations here, once, for the site and the app feed.
'use strict';

/**
 * @param {{ wins?: string[], nominatedFor?: string[] } | null | undefined} tony
 * @returns {{ wins: number, noms: number, wonCategories: string[], lostCategories: string[] }}
 *   noms: nominations including the winning ones. wonCategories and
 *   lostCategories: each category once, for a list.
 */
function tonyTally(tony) {
  const won = (tony && tony.wins) || [];
  const nominatedFor = (tony && tony.nominatedFor) || [];
  const wonCategories = [...new Set(won)];
  // A win recorded without its nomination still counts as a nomination.
  const unlisted = won.filter(w => !nominatedFor.includes(w)).length;
  return {
    wins: won.length,
    noms: nominatedFor.length + unlisted,
    wonCategories,
    lostCategories: [...new Set(nominatedFor)].filter(c => !wonCategories.includes(c)),
  };
}

module.exports = { tonyTally };
