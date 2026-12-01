'use strict';
/**
 * Years that are part of a show's own title (BRO-8591).
 *
 * A show titled "1972", "1984" or "Summer, 1976" carries that year in nearly
 * every review URL slug ("...World-Premiere-of-1972-20261105",
 * "/summer-1976-review-..."). URL-year rules read those digits as the
 * article's year and flagged current reviews as a different production
 * (8 live files across 1972-regional-2026, 1984-2017, summer-1976-2023 on
 * 2026-12-01). Every URL-year rule must drop title years before comparing.
 *
 * Pure, no I/O. Accepts a title string, an array of titles, or a show object
 * ({ title, akaTitles }).
 */

const TITLE_YEAR_RE = /(?:^|[^0-9])(1\d{3}|20\d{2})(?![0-9])/g;

function _titlesOf(input) {
  if (!input) return [];
  if (typeof input === 'string') return [input];
  if (Array.isArray(input)) return input.filter((t) => typeof t === 'string');
  if (typeof input === 'object') {
    const out = [];
    if (typeof input.title === 'string') out.push(input.title);
    if (Array.isArray(input.akaTitles)) out.push(...input.akaTitles.filter((t) => typeof t === 'string'));
    return out;
  }
  return [];
}

/** @returns {Set<number>} four-digit years (1000-2099) appearing in the title(s). */
function showTitleYears(input) {
  const years = new Set();
  for (const title of _titlesOf(input)) {
    for (const m of title.matchAll(TITLE_YEAR_RE)) years.add(parseInt(m[1], 10));
  }
  return years;
}

/** True when `year` is one of the show's title years. */
function isShowTitleYear(year, input) {
  const y = typeof year === 'number' ? year : parseInt(year, 10);
  if (!Number.isFinite(y)) return false;
  return showTitleYears(input).has(y);
}

/**
 * True when a "URL contains year N but show opens in Y" wrongProductionNote
 * came only from the show's own title: N is a title year AND, with title
 * years removed, the URL has no other year more than 2 from Y (the
 * standalone guard's own threshold). Without `url` the second check cannot
 * run, so the answer is false (never clear on the note alone).
 */
function urlYearNoteIsShowTitleYear(note, input, url) {
  if (!note || typeof note !== 'string' || !url) return false;
  const m = note.match(/URL contains year (\d{4})(?: but show opens in (\d{4}))?/);
  if (!m || !isShowTitleYear(parseInt(m[1], 10), input)) return false;
  if (!m[2]) return false;
  const showYear = parseInt(m[2], 10);
  return !urlYearsExcludingTitle(url, input).some((y) => Math.abs(y - showYear) > 2);
}

/**
 * Years in a URL bounded by / - _ . or end of string, minus the show's title
 * years. Used by rebuild-all-reviews.js's URL-YEAR-STANDALONE guard.
 * @param {string} url
 * @param {object|string|string[]} titles - show ({ title, akaTitles }) or title(s)
 * @param {{ min?: number, max?: number }} [range]
 * @returns {number[]}
 */
function urlYearsExcludingTitle(url, titles, { min = 1950, max = 2030 } = {}) {
  if (!url || typeof url !== 'string') return [];
  const skip = showTitleYears(titles);
  const out = [];
  for (const m of url.matchAll(/[/\-_.]((?:19|20)\d\d)(?=[/\-_.]|$)/g)) {
    const y = parseInt(m[1], 10);
    if (y >= min && y <= max && !skip.has(y)) out.push(y);
  }
  return out;
}

module.exports = { showTitleYears, isShowTitleYear, urlYearNoteIsShowTitleYear, urlYearsExcludingTitle };
