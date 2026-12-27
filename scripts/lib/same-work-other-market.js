'use strict';

/**
 * same-work-other-market.js (BRO-9865)
 *
 * The containing-title guard (title-containment.js) rejects a page whose heading
 * names a LONGER catalogue title containing the show's own. When that longer title
 * is only another market's production of the SAME work, the page is the show's own:
 * Playbill's October 2019 "Broadway's The Lightning Thief: The Percy Jackson
 * Musical" roundup was rejected for the-lightning-thief-2019 the day the 2024
 * London run entered shows.json under its full title. Any such addition can break
 * an older show's correct page, so a hand-kept id list alone cannot keep up.
 *
 * Pages with no scoped publish date (Did They Like It, Show Score, BWW /reviews/) are
 * not covered: they still need archive-cache-guard's SAME_WORK_OTHER_MARKET_SHOWS.
 *
 * True only when every signal agrees (anything missing = false, the old verdict):
 *   1. the show is a musical and the longer title is its title plus a punctuated
 *      billing subtitle ending in "Musical" ("X: The Y Musical"). Other subtitles
 *      are often different works ("Othello: The Remix", "Seagull: True Story");
 *   2. no production of the longer title exists in this show's category, nor in
 *      London when this show is a London one (Show Score labels both "(West End)");
 *   3. the page title is a plain review headline for that title in this show's own market;
 *   4. the page's own publish date (scoped metadata only) is inside this opening's window.
 */

const { coreTitle, phraseNorm, defaultShows, maskLongerTitles, findContainingTitleSibling } = require('./title-containment');
const { isLondonMarket, isBroadwayCategory } = require('./venue-classification');

const DAY_MS = 86400000;
// Same window as checkRoundupRunWindow (roundup-link-coverage.js).
const DAYS_BEFORE = 60;
const DAYS_AFTER = 120;

/** Is `longTitle` exactly `shortTitle` plus a punctuated "... Musical" subtitle? */
function isMusicalSubtitleForm(longTitle, shortTitle) {
  const target = coreTitle(shortTitle);
  const long = String(longTitle || '');
  if (!target || !/\bmusical\W*$/i.test(long)) return false;
  return [...long.matchAll(/:|\s[-–—]\s/g)].some((m) => coreTitle(long.slice(0, m.index)) === target);
}

/** phraseNorm with numeric entities decoded first ("Broadway&#8217;s", "&#x27;") and bracketed market labels spelled out. */
function headline(raw) {
  const decode = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ');
  return phraseNorm(String(raw || '')
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => decode(parseInt(h, 16)))
    .replace(/&#(\d{1,7});/g, (_, d) => decode(Number(d)))
    .replace(/\((broadway|west end|off[\s-]west end)\)/gi, ' on $1 ')
    .replace(/\((off[\s-]?broadway)\)/gi, ' $1 '));
}

// How a headline attaches each market to the title (@).
const ATTACHED_MARKET = {
  broadway: /\bbroadway s (?:new )?(?:the |a |an )?@|@ (?:opens |returns )?on broadway\b/,
  'off-broadway': /\boff broadway s (?:new )?(?:the |a |an )?@|@ (?:opens |returns )?off broadway\b/,
  'west-end': /\bwest end s (?:new )?(?:the |a |an )?@|@ (?:opens |returns )?(?:in|on) (?:the |london s )?west end\b/,
  'off-west-end': /@ on off west end\b/,
};
// Every other word a review-page headline may hold. An allowlist on purpose: "National
// Tour", "Heads to the U.K.", "Movie Announced", "Opens in Chicago" and "Starring
// Broadway's Jane Doe" all name the title and a market without being this show's reviews.
const HEADLINE_WORDS = new Set(('review reviews roundup round up read the a for of what do did does critics critic think '
  + 'verdict verdicts weigh in reviewers were was now new musical revival opening night out '
  + 'thought say saying about are is have had to all see show score they like it and tickets playbill broadwayworld com').split(' '));

/** Is this page title just a review headline for `sibling` in `category`'s market? */
function isReviewHeadlineFor(pageTitle, category, sibling) {
  const marked = ` ${headline(pageTitle)} `.replace(` ${sibling} `, ' @ ').trim();
  const attached = ATTACHED_MARKET[category];
  if (!attached || !attached.test(marked)) return false;
  const rest = marked.replace(attached, ' ').trim().replace(/\b(?:talkin broadway|broadway world)$/, ' ');
  const cityWord = isLondonMarket(category) ? 'london' : 'nyc';
  return rest.split(/\s+/).every((w) => !w || w === cityWord || HEADLINE_WORDS.has(w));
}

/** h1/h2 text is free prose, so it only gets a veto: does it name a tour or another market? */
function headingsContradict(headings, category) {
  const text = headline(headings);
  if (/\b(?:tours?|touring|try ?outs?)\b/.test(text)) return true;
  if (isLondonMarket(category)) return /\bbroadway\b/.test(text);
  return /\b(?:west end|london|uk|u k)\b/.test(text)
    || (isBroadwayCategory({ category }) ? /\boff broadway\b/ : /(?<!off )\bbroadway\b/).test(text);
}

/**
 * The catalogue entry a caller means by title + category + opening year, or null
 * when that is not exactly one show. Titles alone repeat across revivals.
 */
function findTargetShow(title, { category, openingYear, shows } = {}) {
  const core = coreTitle(title);
  const hits = (shows || defaultShows()).filter((s) => s && typeof s.title === 'string' && coreTitle(s.title) === core
    && (!category || s.category === category)
    && (!openingYear || Number(String(s.openingDate || '').slice(0, 4)) === openingYear));
  return hits.length === 1 ? hits[0] : null;
}

/** @param {string} [headings] the page's h1/h2 text, when the caller searched it for `sibling` too */
function isSameWorkOtherMarketPage({ html, pageTitle, headings = '', show, sibling, shows } = {}) {
  if (!html || !show || !show.title || !show.category || show.type !== 'musical' || !sibling) return false;
  const siblings = (shows || defaultShows()).filter((s) => s && typeof s.title === 'string' && coreTitle(s.title) === sibling);
  if (!siblings.length || siblings.some((s) => !s.category || s.category === show.category)) return false;
  if (isLondonMarket(show.category) && siblings.some((s) => isLondonMarket(s.category))) return false;
  if (!siblings.every((s) => isMusicalSubtitleForm(s.title, show.title))) return false;
  if (!isReviewHeadlineFor(pageTitle, show.category, sibling) || headingsContradict(headings, show.category)) return false;
  // The guard reports only the longest hit; any other longer title still rejects the page.
  const rest = maskLongerTitles(`${pageTitle} ${headings}`, coreTitle(show.title), [sibling], phraseNorm);
  if (findContainingTitleSibling(rest, show.title, shows ? { shows } : {})) return false;
  const opening = Date.parse(show.openingDate || show.previewsStartDate);
  const published = Date.parse(require('./article-extractor').extractPublishDate(html, undefined, { strictMetadata: true }));
  return Number.isFinite(opening) && Number.isFinite(published)
    && published >= opening - DAYS_BEFORE * DAY_MS && published <= opening + DAYS_AFTER * DAY_MS;
}

module.exports = { isReviewHeadlineFor, isSameWorkOtherMarketPage, isMusicalSubtitleForm, findTargetShow };
