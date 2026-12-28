'use strict';
/**
 * Winners from Wikipedia's New York Drama Critics' Circle article (BRO-10106).
 *
 * Each category is an H3 followed by one or MORE "YEAR: Title - Author" lists
 * (the page lays them out in columns). The only table on the page is "Runners-up".
 * The scraper used to read the first column only and fill the gaps from that
 * table, so 1977-2009 runners-up (Me and My Girl, The Secret Garden) were stored
 * as winners. Never read a table here.
 */

const CATEGORIES = ['Best Play', 'Best American Play', 'Best Foreign Play', 'Best Musical'];

function categoryForHeading(text) {
  const t = String(text || '').replace(/\[.*$/s, '').trim().toLowerCase();
  return CATEGORIES.find((c) => c.toLowerCase() === t) || null;
}

function cleanTitle(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/\s*\((?:musical|play|opera|ballet)\)\s*$/i, '')
    .replace(/\s*[‡†*≠]+\s*$/, '')
    .replace(/\s*\[\d+\]\s*$/, '')
    .trim();
  return cleaned.length > 1 ? cleaned : null;
}

/** @returns {Record<string, Array<{year:number, winner?:string, noAward?:boolean}>>} */
function parseNydccWinners(doc, { minYear }) {
  const result = Object.fromEntries(CATEGORIES.map((c) => [c, []]));
  let category = null;
  for (const node of doc.querySelectorAll('h2, h3, ul')) {
    if (node.tagName !== 'UL') {
      category = categoryForHeading(node.textContent);
      continue;
    }
    if (!category) continue;
    for (const li of node.querySelectorAll('li')) {
      const m = (li.textContent || '').trim().match(/^([12]\d{3}):\s*(.+)/s);
      if (!m) continue;
      const year = parseInt(m[1], 10);
      if (year < minYear || result[category].some((e) => e.year === year)) continue;
      const split = m[2].search(/\s[–-]\s/);
      const italic = li.querySelector('i');
      const title = cleanTitle(italic ? italic.textContent : (split > 0 ? m[2].slice(0, split) : m[2]));
      if (!title) continue;
      result[category].push(/^no award|^not awarded/i.test(title) ? { year, noAward: true } : { year, winner: title });
    }
  }
  for (const c of CATEGORIES) result[c].sort((a, b) => a.year - b.year);
  return result;
}

/** Winners the article held on 2026-12-28, less a few. The history only grows. */
const MIN_WINNERS = { 'Best Play': 80, 'Best American Play': 15, 'Best Foreign Play': 38, 'Best Musical': 60 };

/**
 * A scrape replaces the stored list and enrich removes wins it doesn't back, so a
 * renamed heading or a half-read page must stop the run, never erase real wins.
 */
function assertFullHistory(doc) {
  const all = parseNydccWinners(doc, { minYear: 0 });
  for (const [category, floor] of Object.entries(MIN_WINNERS)) {
    const got = all[category].filter((e) => e.winner).length;
    if (got < floor) throw new Error(`NYDCC "${category}": read ${got} winners, expected at least ${floor}. Page layout changed?`);
  }
}

module.exports = { parseNydccWinners, assertFullHistory, NYDCC_CATEGORIES: CATEGORIES };
