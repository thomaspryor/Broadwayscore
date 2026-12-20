'use strict';
// venue-write-guard-ok: venue is copied into an advisory report line only; nothing here writes shows.json
/**
 * BRO-9575: a New York show that tracked outlets review but shows.json lacks. The census files such an item as
 * 'catalog-gap'. data/diary-shows.json (the Mezzanine catalog) already knows many of these shows (6 of the 11 the
 * benchmark found), but nothing promoted a catalog show into shows.json once outlets started reviewing it.
 * promotableDiaryShows joins the census catalog-gaps to the diary catalog and lists the shows worth adding.
 * PURE: no file or network access.
 */
const { titleWordsAppear } = require('./outlet-census');
const { foldDiacritics } = require('./title-match');

const norm = (t) => foldDiacritics(String(t || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const STOP = new Set(['the', 'and', 'oh', 'a', 'an', 'of', 'in', 'on', 'to', 'for', 'at']);
const sig = (t) => norm(t).split(' ').filter((w) => w.length >= 3 && !STOP.has(w));
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function slugText(url) {
  try { return decodeURIComponent(new URL(url).pathname).replace(/[-_/.]+/g, ' '); } catch { return ''; }
}

/**
 * reports: [{ outletId, catalogGaps: [{ url, headline, publishDate }] }] (census reports)
 * diaryShows: diary-shows.json rows; shows: shows.json rows (to skip what we already carry)
 * Returns [{ title, venue, openingDate, diaryId, reviews: n, outlets: [...], urls: [...] }] with >= minReviews
 * distinct review URLs, most-reviewed first.
 */
function promotableDiaryShows(reports, diaryShows, shows, { minReviews = 2, openedAfter = '2026-04-01' } = {}) {
  // Already carried: same normalized title, or the title before a colon/semicolon (subtitle variants).
  const heldKeys = new Set();
  for (const sh of shows || []) { heldKeys.add(norm(sh.title)); heldKeys.add(norm(String(sh.title || '').split(/\s*[:;]\s*/)[0])); }
  const seenTitles = new Set();
  const cands = (diaryShows || []).filter((d) => {
    if (!d || !d.title || !/new york/i.test(d.city || '') || !/^(off-)?broadway$/i.test(d.category || '')) return false;
    if (String(d.openingDate || '') < openedAfter) return false;
    // At least two significant words: one word ("Mary", "Man") matches any headline that contains it.
    if (sig(d.title).length < 2) return false;
    const key = `${norm(d.title)}|${d.openingDate}`;
    if (heldKeys.has(norm(d.title)) || seenTitles.has(key)) return false;
    seenTitles.add(key);
    return true;
  });
  const byShow = new Map();
  for (const r of reports || []) {
    for (const g of r.catalogGaps || []) {
      const text = `${String(g.headline || '').replace(/\s*\([^)]*\)\s*$/, '')} ${slugText(g.url)}`; // a trailing (Venue) is not the title
      const pub = g.publishDate || '';
      for (const d of cands) {
        // A review runs from about a month before opening to a year after; an older or later item is another production.
        if (pub && d.openingDate && (pub < addDays(d.openingDate, -45) || pub > addDays(d.openingDate, 400))) continue;
        if (!titleWordsAppear({ title: d.title }, text)) continue;
        const e = byShow.get(d.id) || { title: d.title, venue: d.venue, openingDate: d.openingDate, diaryId: d.id, outlets: new Set(), urls: new Set() };
        e.outlets.add(r.outletId); e.urls.add(g.url);
        byShow.set(d.id, e);
      }
    }
  }
  return [...byShow.values()].filter((e) => e.urls.size >= minReviews)
    .map((e) => ({ ...e, reviews: e.urls.size, outlets: [...e.outlets], urls: [...e.urls] }))
    .sort((a, b) => b.reviews - a.reviews);
}

module.exports = { promotableDiaryShows };
