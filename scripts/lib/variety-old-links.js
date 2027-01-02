'use strict';

// BRO-10507: old Variety links, fixed where the link is published (review records are untouched).
// 1. /review/VE<id>.html?... and index.asp?...reviewid=VE<id> answer 404; the bare id form opens.
// 2. Some stored links carry a made-up article id and redirect to an unrelated page. Each was
//    opened on 2027-01-02; the replacement was checked for title, byline and date, and a link
//    with no checked replacement is published with no link.

const PAGE = 'https://variety.com';

// path of the bad link (no query, no trailing slash) -> checked replacement path, or null
const WRONG_LINKS = {
  '/2007/legit/reviews/110-in-the-shade-1200556534': null,
  '/2008/legit/reviews/glory-days-1200472041': null,
  '/2006/legit/reviews/losing-louie-1200515891': null,
  '/2007/legit/reviews/mauritius-1200558951': null,
  '/2011/legit/reviews/seminar-1117946828': null,
  '/2010/legit/reviews/the-scottsboro-boys-1117944127': null,
  '/2007/legit/reviews/the-seafarer-1200557847': null,
  '/2011/legit/reviews/war-horse-1117945115': null,
  '/2007/legit/reviews/cyrano-de-bergerac-1200558847': '/2007/film/awards/cyrano-de-bergerac-9-1200554834/',
  '/2006/legit/reviews/ring-of-fire-1200515194': '/2006/legit/markets-festivals/ring-of-fire-2-1200517727/',
  '/2007/legit/reviews/the-pirate-queen-1200555555': '/2007/legit/reviews/the-pirate-queen-1200509148/',
  '/2005/legit/reviews/the-woman-in-white-1200527396': '/2005/legit/markets-festivals/the-woman-in-white-1200520190/',
  '/2009/legit/reviews/wishful-drinking-1200476471': '/2009/film/awards/wishful-drinking-3-1200477079/',
};

/**
 * The link to publish for a stored url: the url itself unless it is an old Variety shape or a
 * known wrong page. Returns null when a wrong page has no checked replacement.
 */
function fixVarietyUrl(url) {
  if (!url || typeof url !== 'string') return url;
  let u;
  try { u = new URL(url); } catch { return url; }
  if (!/^(www\.)?variety\.com$/i.test(u.hostname)) return url;
  const path = u.pathname.replace(/\/+$/, '');
  const key = path.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(WRONG_LINKS, key)) {
    return WRONG_LINKS[key] && PAGE + WRONG_LINKS[key];
  }
  const old = /^\/review\/(VE\d+)(\.html)?$/i.exec(path);
  if (old && (old[2] || u.search)) return `${PAGE}/review/${old[1].toUpperCase()}`;
  if (/^\/index\.asp$/i.test(path)) {
    const id = /[?&]reviewid=(VE\d+)(&|$)/i.exec(u.search);
    if (id) return `${PAGE}/review/${id[1].toUpperCase()}`;
  }
  return url;
}

/** For joining a review file to its reviews.json row: the url the rebuild publishes for it ('' for a dropped link). */
const asPublished = (url) => fixVarietyUrl(url) || '';

module.exports = { fixVarietyUrl, asPublished, WRONG_LINKS };
