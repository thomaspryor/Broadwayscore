'use strict';
// BRO-10399: reader-facing wording decisions for show and comparison pages.

const bare = (s) => String(s || '').replace(/^the\s+/i, '');

/** Is the market label ("at the Royal Opera House") the venue said again? */
function labelRepeatsVenue(marketLabel, venue) {
  if (!venue || !String(marketLabel).startsWith('at ')) return false;
  const name = bare(marketLabel.slice(3));
  // Whole words only: "at the Met" is not "Metropolitan Opera House" said again.
  const house = bare(venue);
  return house.startsWith(name) && !/\w/.test(house.charAt(name.length));
}

/** The label for a "Where is X playing…?" question: never one that names the place being asked for. */
function whereQuestionLabel(marketLabel) {
  return String(marketLabel).startsWith('at ') ? '' : ` ${marketLabel}`;
}

const LONDON = new Set(['west-end', 'off-west-end', 'uk-regional']);

/** Header/footer market of a comparison from its two shows' markets. Mixed cities keep the default. */
function comparisonMarket(a, b) {
  if (a === b) return a;
  return LONDON.has(a) && LONDON.has(b) ? 'west-end' : 'nyc';
}

module.exports = { labelRepeatsVenue, whereQuestionLabel, comparisonMarket };
