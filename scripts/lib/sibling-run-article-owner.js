'use strict';
// BRO-7116: a generic title ("A Christmas Carol") is staged by many productions at once. The gap
// audit's Playbill/BWW roundup search matches on title tokens alone, so the New York (Off-)Broadway
// roundup for "Andy Karl in A Christmas Carol" was attached to the Cygnet Theatre (San Diego) show
// and its one new reviewer URL alerted as "missing 1 cited review(s)" on 2026-12-12. A New York
// roundup whose slug names the New York market belongs to the same-titled Broadway/Off-Broadway
// show that opened about when the article ran, never to a regional or tour staging of that title.
const { normTitle } = require('./show-score-miscitation');

const NYC_CATEGORIES = new Set(['broadway', 'off-broadway']);
const NYC_SLUG_RE = /(^|[^a-z0-9])(off-?broadway|on-?broadway|broadway|pac-?nyc|nyc)([^a-z0-9]|$)/i;
const WINDOW_DAYS = 60;

function slugOf(url) {
  try { return decodeURIComponent(new URL(url).pathname); } catch { return ''; }
}

/** Pure: the id of the same-titled New York show an article belongs to, or null. */
function siblingRunArticleOwner(show, articleUrl, publishDate, allShows) {
  if (!show || !articleUrl || !publishDate || !Array.isArray(allShows)) return null;
  // Regional only: a tour roundup legitimately says "Broadway" (Broadway in <city>, national tours).
  if (show.category !== 'regional') return null;
  const slug = slugOf(articleUrl);
  if (!NYC_SLUG_RE.test(slug)) return null;
  // A slug that names this staging's own theatre or city is its own roundup.
  const flat = slug.toLowerCase().replace(/[^a-z0-9]/g, '');
  const place = String(show.venue || '').split(',').map((x) => x.toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '')).filter((x) => x.length >= 5);
  if (place.some((x) => flat.includes(x))) return null;
  const pub = Date.parse(publishDate);
  if (!Number.isFinite(pub)) return null;
  const mine = normTitle(show.title);
  if (!mine) return null;
  const owners = allShows.filter((s) => {
    if (!s || s.id === show.id || !NYC_CATEGORIES.has(s.category) || normTitle(s.title) !== mine) return false;
    const opened = Date.parse(s.openingDate || s.previewsStartDate || '');
    return Number.isFinite(opened) && Math.abs(pub - opened) <= WINDOW_DAYS * 86400000;
  });
  // Two New York shows of one title in the window: ownership is unclear, keep the article.
  return owners.length === 1 ? owners[0].id : null;
}

module.exports = { siblingRunArticleOwner, WINDOW_DAYS };
