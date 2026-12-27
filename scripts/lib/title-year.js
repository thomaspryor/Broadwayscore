'use strict';
/**
 * title-year.js (BRO-8990): which years in a heading say something about the
 * PRODUCTION, as opposed to being part of the show's own name.
 *
 * "The Dead, 1904" (Irish Rep, Dec 2026) had a correct Show Score page rated by
 * 76 people. The year check read the 1904 in its title as a production year,
 * called the page another production's, and every scrape for three weeks threw
 * the rating away. Same trap for "1984" and "Summer, 1976".
 *
 * Pure: no I/O. Used by page-validator.js and discover-opening-night-reviews.js.
 */
const YEAR_RE = /\b(19\d{2}|20\d{2})\b/g;

/**
 * Years in `text` usable as production evidence. Empty when the only years
 * there are the show title's own; otherwise every year, so a page naming a
 * real other year ("The Dead, 1904 (2018)") is still judged as before.
 * @param {string} text
 * @param {string} showTitle
 * @returns {number[]}
 */
function productionYearsIn(text, showTitle) {
  const years = String(text || '').match(YEAR_RE) || [];
  const own = new Set(String(showTitle || '').match(YEAR_RE) || []);
  return years.some((y) => !own.has(y)) ? years.map(Number) : [];
}

/**
 * Search-result filter: a year more than 3 off the opening, with no year
 * within 1 of it, means another production.
 */
function namesOtherProductionYear(text, showTitle, openingYear) {
  if (!openingYear) return false;
  const years = productionYearsIn(text, showTitle);
  return years.some((y) => Math.abs(y - openingYear) > 3) && !years.some((y) => Math.abs(y - openingYear) <= 1);
}

module.exports = { productionYearsIn, namesOtherProductionYear };
