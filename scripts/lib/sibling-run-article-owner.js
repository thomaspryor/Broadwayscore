'use strict';
// BRO-7116: a generic title ("A Christmas Carol") is staged by many productions at once. The gap
// audit's Playbill/BWW roundup search matches on title tokens alone, so the New York (Off-)Broadway
// roundup for "Andy Karl in A Christmas Carol" was attached to the Cygnet Theatre (San Diego) show
// and its one new reviewer URL alerted as "missing 1 cited review(s)" on 2026-12-12. A roundup whose
// HEADLINE (page content, never the URL) names the New York market belongs to the same-titled
// Broadway/Off-Broadway show that opened about when the article ran, never to a regional staging.
const { normTitle } = require('./show-score-miscitation');
const { foldDiacritics } = require('./title-match');
const { toDateMs } = require('./date-utils');

const NYC_CATEGORIES = new Set(['broadway', 'off-broadway']);
const NYC_TITLE_RE = /(^|[^a-z0-9])(off-?\s?broadway|on\s+broadway|broadway|pac\s?nyc|nyc|new\s+york)([^a-z0-9]|$)/i;
const WINDOW_DAYS = 60;

// Words of the regional staging's own place (theatre and city parts), 4+ letters, generic words dropped.
const GENERIC = new Set(['theatre', 'theater', 'playhouse', 'center', 'centre', 'company', 'repertory', 'performing', 'arts']);
function placeWords(show) {
  const words = foldDiacritics(String(show.venue || '')).toLowerCase().replace(/[^a-z\s,]/g, ' ').split(/[\s,]+/);
  return words.filter((w) => w.length >= 4 && !GENERIC.has(w));
}

// BRO-10133: "A Wonderful Life" (Santa Monica) is not spelled like Broadway's "It's A Wonderful
// Life: A Live Radio Play", so its roundup read as the regional show's. A New York title also owns
// the article when the headline carries its whole main title and that title contains ours.
function sameRunTitle(theirTitle, mine, headline) {
  if (normTitle(theirTitle) === mine) return true;
  const main = normTitle(String(theirTitle || '').split(/:| [-–—] /)[0]);
  return !!main && ` ${main} `.includes(` ${mine} `) && headline.includes(` ${main} `);
}

/** Pure: the id of the same-titled New York show an article belongs to, or null (keep the article). */
function siblingRunArticleOwner(show, articleTitle, publishDate, allShows) {
  if (!show || !articleTitle || !publishDate || !Array.isArray(allShows)) return null;
  // Regional only: a tour roundup legitimately says "Broadway" (Broadway in <city>, national tours).
  if (show.category !== 'regional') return null;
  const title = foldDiacritics(String(articleTitle)).toLowerCase();
  if (!NYC_TITLE_RE.test(title)) return null;
  // A headline naming this staging's own theatre or city is its own roundup. A show with no venue
  // on file has no such evidence, so it is kept too.
  const place = placeWords(show);
  if (!place.length || place.some((w) => title.includes(w))) return null;
  const pub = toDateMs(publishDate);
  if (!Number.isFinite(pub)) return null;
  const mine = normTitle(show.title);
  const headline = ` ${normTitle(articleTitle)} `;
  if (!mine || title.replace(/[^a-z0-9]+/g, ' ').indexOf(mine) < 0) return null;
  const owners = allShows.filter((s) => {
    if (!s || s.id === show.id || !NYC_CATEGORIES.has(s.category) || !sameRunTitle(s.title, mine, headline)) return false;
    const opened = toDateMs(s.openingDate || s.previewsStartDate || '');
    return Number.isFinite(opened) && Math.abs(pub - opened) <= WINDOW_DAYS * 86400000;
  });
  // Two New York shows of one title in the window: ownership is unclear, keep the article.
  const exact = owners.filter((s) => normTitle(s.title) === mine);
  const pool = exact.length ? exact : owners;
  return pool.length === 1 ? pool[0].id : null;
}

module.exports = { siblingRunArticleOwner, WINDOW_DAYS };
