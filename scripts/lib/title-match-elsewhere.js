'use strict';
/**
 * BRO-10446: is an item matched on its title alone about a staging we do not list?
 *
 * The outlet poller files a title match straight away. settleContestedTitles (BRO-9420) tells two listed shows of one title
 * apart, but a staging with no row of its own has no rival there: a Los Angeles puppet Nutcracker was filed on the Coliseum's,
 * and a Keswick Christmas Carol on the Old Vic's. So the page is read (free fetch), and the match is dropped only when the page
 * gives some other house and nothing of this show: not its house, no word of it, not one cast or creative name. Only often-staged
 * titles are asked: on a title with one or two stagings the page's other house is a mention, and 3% of real reviews were lost.
 *
 * Fail-open everywhere else: a page that cannot be read, names no house at all, or belongs to a tour (its stops are not on
 * file) keeps the match. A missed review is worse than a wrong one the later checks still catch.
 */
const { pageConfirmsShow, pageNamesHouse, pageNamesTitle, itemNamesShowHouse, titleForms } = require('./outlet-listing-helpers');
const { pageNamesHouseShort } = require('./contested-title');
const { isTourShow } = require('./tour-family');
const { isUkTourVenue } = require('./market-label');

// "Bob Baker Marionette Theater", "Jack Studio Theatre", "Theatre by the Lake", "Theatre Royal Brighton", "Theatre West".
const CAP = "[A-Z][\\p{L}'’.&-]*";
const HOUSE_RE = new RegExp(`\\b(?:${CAP}\\s+){1,4}(?:Theatre|Theater|Playhouse|Opera House|Auditorium|Arts Cent(?:re|er))\\b|\\bTheatre (?:by the |Royal )?${CAP}`, 'gu');
// Site furniture and general phrases, not a house: "London Theatre Reviews", "Musical Theatre", "New York Theater".
const NOT_A_HOUSE = new Set(['the', 'a', 'at', 'in', 'of', 'and', 'by', 'for', 'theatre', 'theater', 'musical', 'music', 'dance', 'live', 'new', 'york', 'london', 'west', 'end', 'off', 'broadway',
  'uk', 'us', 'american', 'british', 'regional', 'fringe', 'children', "children's", 'immersive', 'physical', 'puppet', 'review', 'reviews', 'news', 'tickets', 'national', 'company', 'festival', 'awards',
  'arts', 'culture', 'film', 'books', 'opera', 'comedy', 'home', 'about', 'contact', 'search', 'menu', 'categories', 'tags', 'share', 'posted', 'more', 'all', 'best', 'top', 'my', 'your', 'our', 'this', 'that']);

/** Does the page give a house that is not this show's? */
function pageGivesAnotherHouse(text, show) {
  const venue = String((show && show.venue) || '').toLowerCase();
  return (String(text || '').match(HOUSE_RE) || []).some((m) => {
    const own = m.toLowerCase().split(/\s+/).filter((w) => w.length >= 3 && !NOT_A_HOUSE.has(w) && !/^(?:playhouse|house|auditorium|centre|center|royal)$/.test(w));
    return own.length > 0 && !own.some((w) => venue.includes(w));
  });
}

/** The words of a show's house that name it: "Southwark", "Globe", never "Theatre". */
function ownHouseWords(show) {
  return String((show && show.venue) || '').split(/[^\p{L}'’]+/u).filter((w) => w.length >= 4 && /^\p{Lu}/u.test(w)
    && !NOT_A_HOUSE.has(w.toLowerCase()) && !/^(?:playhouse|house|auditorium|centre|center|royal|stage|studio|hall|performing)$/i.test(w));
}
/** One of them on the page, capitalised ("at the Globe", "Southwark Playhouse Borough"), is enough to keep the match. */
function pageHasOwnHouseWord(text, show) {
  return ownHouseWords(show).some((w) => new RegExp(`(?<![\\p{L}])${w.replace(/['’]/g, "['’]?")}(?![\\p{L}])`, 'u').test(String(text || '')));
}

/** Titles staged in at least three houses we list ("A Christmas Carol", "Nutcracker"). "Eelpout" has one staging: its page is about it. */
const MIN_STAGINGS = 3;
function isOftenStaged(show, allShows) {
  const mine = titleForms(show);
  const houses = new Set();
  for (const o of allShows || []) if (o && o.venue && titleForms(o).some((f) => mine.includes(f))) houses.add(o.venue);
  return houses.size >= MIN_STAGINGS;
}

/** True only when the page reviews a staging elsewhere (see above). */
function pageIsAnotherProduction(text, show, { nowMs = Date.now(), otherShows = [], allShows = [], headline = '' } = {}) {
  if (!show || !isOftenStaged(show, allShows) || isTourShow(show) || isUkTourVenue(show.venue)) return false;
  if (!pageNamesTitle(text, show) || pageNamesHouse(text, show) || pageNamesHouseShort(text, show) || pageHasOwnHouseWord(text, show)) return false;
  return !pageConfirmsShow(text, show, { nowMs, otherShows, headline }) && pageGivesAnotherHouse(text, show);
}

/**
 * The title-only matches an item should not be filed on. ctx: readPage(url) → visible text or null, holdElsewhere(showId)
 * remembers a refusal made here and isElsewhere(showId) recalls it (its own key: an unreadable page never counts as one), isFiled(showId) says the url is already filed there.
 * @returns {Promise<Array>} shows to drop
 */
async function matchesElsewhere({ url, headline = '', urlSlug = '' }, direct, { readPage, otherShows = [], allShows = [], isFiled = () => false, isElsewhere = () => false, holdElsewhere = () => {}, nowMs = Date.now(), log = console.log } = {}) {
  const slug = String(urlSlug || '').toLowerCase().replace(/[^\p{L}\d]+/gu, '-');
  // A show this url is already filed on stays: the caller skips it, and it tells a round-up from a single review.
  const open = direct.filter((s) => !isFiled(s.id) && isOftenStaged(s, allShows) && !itemNamesShowHouse(s, headline, urlSlug)
    && !ownHouseWords(s).some((w) => `-${slug}-`.includes(`-${w.toLowerCase().replace(/['’]/g, '')}-`)));
  if (!readPage || !open.length) return [];
  const held = open.filter((s) => isElsewhere(s.id));
  const unread = open.filter((s) => !held.includes(s));
  const text = unread.length ? await readPage(url) : null;
  const drop = text ? unread.filter((s) => pageIsAnotherProduction(text, s, { nowMs, otherShows, allShows, headline })) : [];
  for (const s of drop) {
    holdElsewhere(s.id);
    log(`  [elsewhere] ${s.id}: the page gives another house and nothing of this show, not filed: "${(headline || url).slice(0, 80)}"`);
  }
  return [...held, ...drop];
}

module.exports = { pageGivesAnotherHouse, pageIsAnotherProduction, matchesElsewhere };
