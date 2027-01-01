'use strict';
/**
 * The one key for "are these two rows productions of the same title?" (BRO-10505, GitHub #1275).
 *
 * Every copy of this rule used to delete whatever was not [a-z0-9_ ], so "Les Misérables" keyed as
 * "les misrables" and never met "Les Miserables" in Other Productions. Hyphens, slashes, dashes and
 * "&" split titles the same way ("Moby-Dick", "Topdog / Underdog", "Romeo & Juliet"). Use this
 * instead of writing another .replace() chain; production-title-key.test.mjs fails on a new copy.
 *
 * Folded: case, accents, apostrophes and quotes, "&"/"+"/"and", any other punctuation or spacing.
 * Kept: word breaks ("Ghost Light" and Punchdrunk's "Ghostlight" are different shows), a leading
 * "The", subtitles. Two different works may still share a title: see work-identity.js differentWorks.
 *
 * No dependencies: browser code imports it.
 */

/**
 * @param {string|null|undefined} title
 * @returns {string}
 */
function productionTitleKey(title) {
  const raw = String(title ?? '');
  const key = raw
    .normalize('NFD').replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/&|\s\+\s/g, ' and ')
    .replace(/['‘’ʼ′`´]/g, '')
    // A lone dot inside a word is not a word break: "4.48 Psychosis" is "448 Psychosis".
    .replace(/([\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, '$1')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  // A title with no letters or digits must not match every other such title.
  return key || raw.trim();
}

/**
 * The same key without a trailing production year: "Cabaret (2014)" and "Cabaret".
 * @param {string|null|undefined} title
 * @returns {string}
 */
function productionTitleKeyNoYear(title) {
  return productionTitleKey(String(title ?? '').replace(/\s*\(\d{4}\)\s*$/, ''));
}

/** Accents and apostrophes only: the part of a title that is a spelling, not a billing choice. */
const spelling = (t) => String(t ?? '').normalize('NFC').toLowerCase().replace(/[‘’ʼ′`´]/g, "'")
  .replace(/(?<![\p{L}\p{M}])'|'(?!\p{L})/gu, ' ') // a quote mark, not an apostrophe: 'Wells'
  .replace(/[^\p{L}\p{M}\p{N}']+/gu, ' ').trim();
const unmarked = (t) => t.normalize('NFD').replace(/\p{M}+/gu, '').replace(/'/g, '');

/**
 * Titles stored with and without their accents or apostrophes ("Les Miserables" beside
 * "Les Misérables"). They group correctly either way; readers still see two spellings.
 * @param {Array<{id: string, title: string}>} shows
 * @returns {Array<{titles: string[], ids: string[]}>} ids are the rows with fewer marks, the ones to retitle
 */
function titleSpellingSplits(shows) {
  const groups = new Map();
  for (const s of shows || []) {
    if (!s || typeof s.title !== 'string') continue;
    const sp = spelling(s.title);
    const k = unmarked(sp);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ id: s.id, title: s.title, sp });
  }
  const marks = (sp) => sp.normalize('NFD').length;
  const out = [];
  for (const rows of groups.values()) {
    if (new Set(rows.map((r) => r.sp)).size < 2) continue;
    const most = Math.max(...rows.map((r) => marks(r.sp)));
    out.push({ titles: [...new Set(rows.map((r) => r.title))], ids: rows.filter((r) => marks(r.sp) < most).map((r) => r.id) });
  }
  return out;
}

module.exports = { productionTitleKey, productionTitleKeyNoYear, titleSpellingSplits };
