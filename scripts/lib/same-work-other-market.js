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
 * True only when every signal agrees (anything missing = false, the old verdict):
 *   1. the show is a musical and the longer title is its title plus a punctuated
 *      billing subtitle ending in "Musical" ("X: The Y Musical"). Other subtitles
 *      are often different works ("Othello: The Remix", "Seagull: True Story");
 *   2. no production of the longer title exists in this show's category, nor in
 *      London when this show is a London one (Show Score labels both "(West End)");
 *   3. the page title names this show's own market;
 *   4. the page's own publish date (scoped metadata only) is inside this opening's window.
 */

const { coreTitle, phraseNorm, defaultShows, containsAsWords, maskLongerTitles, findContainingTitleSibling } = require('./title-containment');
const { detectPageMarketSignal } = require('./page-market-qualifier');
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

/** phraseNorm with numeric entities decoded first ("Broadway&#8217;s", "&#x27;"). */
function headline(pageTitle) {
  const decode = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ');
  return phraseNorm(String(pageTitle || '')
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => decode(parseInt(h, 16)))
    .replace(/&#(\d{1,7});/g, (_, d) => decode(Number(d))));
}

/** A trailing "| Broadway World" / "- Talkin' Broadway" is the publisher, not a market. */
function withoutSiteName(pageTitle) {
  return String(pageTitle || '').replace(/\s*(?:\||\s[-–—]\s)[^|]*\b(?:Talkin\W+Broadway|Broadway\s?(?:World|\.com|News|Direct))\s*$/i, '');
}

/** Does this normalised text mention a tour, a tryout, or a market other than `category`? */
function namesOtherMarket(text, category) {
  if (/\b(?:tour|touring|tryout|pre broadway|broadway bound|before|ahead of)\b/.test(text)) return true;
  if (isLondonMarket(category)) return /\bbroadway\b/.test(text);
  return /\b(?:west end|london|uk)\b/.test(text)
    || (isBroadwayCategory({ category }) ? /\boff broadway\b/ : /(?<!off )\bbroadway\b/).test(text);
}

// The wording has to be attached to the title: "Starring Broadway's Jane Doe" and
// "National Tour, Before It Lands on Broadway" both mention Broadway without being there.
function pageNamesMarket(html, pageTitle, category, sibling) {
  const title = withoutSiteName(pageTitle);
  const text = headline(title);
  if (!containsAsWords(text, sibling)) return false; // sibling came from an h1/h2, title is about something else
  if (namesOtherMarket(text, category)) return false;
  const signal = detectPageMarketSignal(html, pageTitle);
  if (signal && signal.category !== category) return false;
  const onBroadway = isBroadwayCategory({ category });
  if (!onBroadway && category !== 'off-broadway') return !!signal;
  const market = onBroadway ? '(?<!off )broadway' : 'off broadway';
  const link = onBroadway ? 'on ' : '';
  if (new RegExp(`\\b${market} s (?:new )?(?:the |a |an )?${sibling}\\b`).test(text)) return true;
  // "X on Broadway", "X Opens Off-Broadway"; never the page-type "X Off-Broadway Reviews".
  if (new RegExp(`\\b${sibling} (?:opens |returns )?${link}${market}\\b(?! reviews)`).test(text)) return true;
  if ((onBroadway ? /\(broadway\)/i : /\(off[\s-]?broadway\)/i).test(title)) return true;
  // Not 'canonical-path': Show Score's /broadway-shows/ bucket also holds Off-Broadway pages.
  return !!signal && signal.strength === 'jsonld-location';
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

/**
 * @param {string} [headingText] everything the caller searched for `sibling` (title + h1 + h2);
 *   defaults to the page title.
 */
function isSameWorkOtherMarketPage({ html, pageTitle, headingText, show, sibling, shows } = {}) {
  if (!html || !show || !show.title || !show.category || show.type !== 'musical' || !sibling) return false;
  const siblings = (shows || defaultShows()).filter((s) => s && typeof s.title === 'string' && coreTitle(s.title) === sibling);
  if (!siblings.length || siblings.some((s) => !s.category || s.category === show.category)) return false;
  if (isLondonMarket(show.category) && siblings.some((s) => isLondonMarket(s.category))) return false;
  if (!siblings.every((s) => isMusicalSubtitleForm(s.title, show.title))) return false;
  if (!pageNamesMarket(html, pageTitle, show.category, sibling)) return false;
  // An h1/h2 may contradict a fine <title> ("... National Tour").
  if (headingText && namesOtherMarket(headline(headingText.replace(pageTitle, ' ')), show.category)) return false;
  // The guard reports only the longest hit; any other longer title still rejects the page.
  const rest = maskLongerTitles(headingText || pageTitle, coreTitle(show.title), [sibling], phraseNorm);
  if (findContainingTitleSibling(rest, show.title, shows ? { shows } : {})) return false;
  const opening = Date.parse(show.openingDate || show.previewsStartDate);
  const published = Date.parse(require('./article-extractor').extractPublishDate(html, undefined, { strictMetadata: true }));
  return Number.isFinite(opening) && Number.isFinite(published)
    && published >= opening - DAYS_BEFORE * DAY_MS && published <= opening + DAYS_AFTER * DAY_MS;
}

module.exports = { isSameWorkOtherMarketPage, isMusicalSubtitleForm, findTargetShow };
