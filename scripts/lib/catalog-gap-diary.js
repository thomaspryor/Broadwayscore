'use strict';
/**
 * BRO-9575: a New York show that tracked outlets review but shows.json lacks. The census files such an item as
 * 'catalog-gap'. data/diary-shows.json (the Mezzanine catalog) already knows many of these shows (6 of the 11 the
 * benchmark found), but nothing promoted a catalog show into shows.json once outlets started reviewing it.
 * promotableDiaryShows joins the census catalog-gaps to the diary catalog and lists the shows worth adding.
 * PURE: no file or network access.
 */
const { titleWordsAppear } = require('./outlet-census');

function slugText(url) {
  try { return decodeURIComponent(new URL(url).pathname).replace(/[-_/.]+/g, ' '); } catch { return ''; }
}
const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * reports: [{ outletId, catalogGaps: [{ url, headline, publishDate }] }] (census reports)
 * diaryShows: diary-shows.json rows; shows: shows.json rows (to skip what we already carry)
 * Returns [{ title, venue, openingDate, diaryId, reviews: n, outlets: [...], urls: [...] }] with >= minReviews
 * distinct review URLs, most-reviewed first.
 */
function promotableDiaryShows(reports, diaryShows, shows, { minReviews = 2, openedAfter = '2026-04-01' } = {}) {
  const held = new Set((shows || []).map((s) => norm(s.title)));
  const cands = (diaryShows || []).filter((d) => d && d.title && /new york/i.test(d.city || '')
    && /broadway/i.test(d.category || '') && String(d.openingDate || '') >= openedAfter && norm(d.title).split(' ').length >= 2
    && !held.has(norm(d.title)));
  const byShow = new Map();
  for (const r of reports || []) {
    for (const g of r.catalogGaps || []) {
      const text = `${g.headline || ''} ${slugText(g.url)}`;
      for (const d of cands) {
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
