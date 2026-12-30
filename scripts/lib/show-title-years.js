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
 * True when the year token ending at `endIdx` in `url` is followed by a month
 * segment ("/1984/06/", "/1984/6/", "/1984/jun/", "-1976-11-"): that is a real date, so a title year in
 * that position is NOT skipped (Codex review, BRO-8591).
 */
const MONTH_TOKEN = '(?:0?[1-9]|1[0-2]|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)';
const MONTH_AFTER_RE = new RegExp(`^[/\\-_.]${MONTH_TOKEN}(?=[/\\-_.]|$)`, 'i');
function followedByMonth(url, endIdx) {
  // Numeric (06, 6) or named (jun, Guardian /stage/2023/jun/18/) month.
  return MONTH_AFTER_RE.test(url.slice(endIdx));
}

/**
 * Year of a structured YYYYMMDD date suffix (BWW article ids,
 * "...-20261105"). Always a date, never a title, so never skipped.
 */
function compactDateYear(url, { min = 1950, max = 2030 } = {}) {
  if (!url || typeof url !== 'string') return null;
  const m = url.match(/-((?:19|20)\d{2})(0[1-9]|1[0-2])([0-2]\d|3[01])\d{0,2}(?:[/?#]|$)/);
  if (!m) return null;
  const y = parseInt(m[1], 10);
  return y >= min && y <= max ? y : null;
}

/**
 * Years in a URL bounded by / - _ . or end of string, minus bare occurrences
 * of the show's title years (a title year followed by a month segment is a
 * date and is kept). Used by rebuild-all-reviews.js's URL-YEAR-STANDALONE
 * guard and the ingest-time isUrlYearOutsideWindow.
 * @param {string} url
 * @param {object|string|string[]} titles - show ({ title, akaTitles }) or title(s)
 * @param {{ min?: number, max?: number }} [range]
 * @returns {number[]}
 */
function urlYearsExcludingTitle(url, titles, { min = 1950, max = 2030 } = {}) {
  if (!url || typeof url !== 'string') return [];
  const skip = showTitleYears(titles);
  const out = [];
  let skipped = false;
  for (const m of url.matchAll(/[/\-_.]((?:19|20)\d\d)(?=[/\-_.]|$)/g)) {
    const y = parseInt(m[1], 10);
    if (y < min || y > max) continue;
    if (skip.has(y) && !followedByMonth(url, m.index + m[0].length)) { skipped = true; continue; }
    out.push(y);
  }
  // A skipped title year must not hide a YYYYMMDD suffix date
  // ("Review-1972-20141105"). Only read when a title year was skipped, so
  // every other show sees exactly the old year list.
  if (skipped) {
    const compact = compactDateYear(url, { min, max });
    if (compact != null && !out.includes(compact)) out.push(compact);
  }
  return out;
}

/**
 * The rebuild's dateless URL-year guard: the URL's closest year when every year
 * in it is more than 2 years from the opening, else null. A national tour plays
 * for years, so any year it was on the road counts as its own (BRO-10189: 2020
 * reviews of the 2017 to 2020 Aladdin tour were hidden as another production).
 * @param {number[]} urlYears
 * @param {number} openYear
 * @param {{ from: number, to: number }|null} [tourRun] - pass only for national tours
 * @returns {number|null}
 */
function urlYearFarFromShow(urlYears, openYear, tourRun = null) {
  if (!urlYears.length) return null;
  const closest = urlYears.reduce((best, y) => (Math.abs(y - openYear) < Math.abs(best - openYear) ? y : best));
  if (Math.abs(closest - openYear) <= 2) return null;
  if (tourRun && urlYears.some(y => y >= tourRun.from && y <= tourRun.to)) return null;
  return closest;
}

/**
 * First /YYYY/ path segment that is not a bare title year, or null.
 * Shared by the readers that take "the URL's path year" (review-guards
 * evaluateUrlYearGuard, content-filters isUrlYearOutsideWindow,
 * audit-wrong-production-reviews).
 */
function firstPathYearExcludingTitle(url, titles, { min = 0, max = 9999 } = {}) {
  if (!url || typeof url !== 'string') return null;
  const skip = showTitleYears(titles);
  for (const m of url.matchAll(/\/((?:19|20)\d{2})(?=\/)/g)) {
    const y = parseInt(m[1], 10);
    if (y < min || y > max) continue;
    if (skip.has(y) && !followedByMonth(url, m.index + m[0].length)) continue;
    return y;
  }
  return null;
}

/**
 * True when a "URL contains year N but show opens in Y" wrongProductionNote
 * came only from the show's own title: N is a title year AND, with bare title
 * years removed, the URL has no other year (path/slug or YYYYMMDD suffix)
 * more than 2 from Y (the standalone guard's own threshold). Without `url`
 * the second check cannot run, so the answer is false (never clear on the
 * note alone).
 */
function urlYearNoteIsShowTitleYear(note, input, url) {
  if (!note || typeof note !== 'string' || !url) return false;
  const m = note.match(/URL contains year (\d{4})(?: but show opens in (\d{4}))?/);
  if (!m || !isShowTitleYear(parseInt(m[1], 10), input)) return false;
  if (!m[2]) return false;
  const showYear = parseInt(m[2], 10);
  const years = urlYearsExcludingTitle(url, input);
  const compact = compactDateYear(url);
  if (compact != null) years.push(compact);
  return !years.some((y) => Math.abs(y - showYear) > 2);
}

/**
 * Year of a fully dated url PATH (/stage/2024/dec/17/, /2013/01/31/), else
 * null (BRO-8648). Year, month and day segments are all required, so a title
 * year (/1984/), an archive bucket (/2024/10/) or an id is never a date; the
 * query string and fragment are never read.
 */
function datedPathYear(url) {
  let pathname;
  try { pathname = new URL(String(url || '')).pathname; } catch { return null; }
  const m = new RegExp(`/((?:19|20)\\d{2})/${MONTH_TOKEN}/(?:0?[1-9]|[12]\\d|3[01])(?:/|$)`, 'i').exec(pathname);
  return m ? parseInt(m[1], 10) : null;
}

module.exports = {
  datedPathYear,
  showTitleYears,
  isShowTitleYear,
  urlYearNoteIsShowTitleYear,
  urlYearsExcludingTitle,
  urlYearFarFromShow,
  firstPathYearExcludingTitle,
  compactDateYear,
  followedByMonth,
};
