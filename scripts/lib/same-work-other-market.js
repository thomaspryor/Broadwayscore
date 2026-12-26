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
 *   1. the longer catalogue title is this title plus a punctuated subtitle
 *      ("X: The Y Musical"); "Christmas Carol Goes Wrong" is not a subtitle;
 *   2. no production of the longer title exists in this show's category;
 *   3. the page title names this show's own market;
 *   4. the page's own publish date (scoped metadata only) is inside this opening's window.
 */

const { coreTitle, defaultShows } = require('./title-containment');
const { detectPageMarketSignal } = require('./page-market-qualifier');

const DAY_MS = 86400000;
// Same window as checkRoundupRunWindow (roundup-link-coverage.js).
const DAYS_BEFORE = 60;
const DAYS_AFTER = 120;

/** Is `longTitle` exactly `shortTitle` followed by a punctuated subtitle? */
function isSubtitledForm(longTitle, shortTitle) {
  const target = coreTitle(shortTitle);
  if (!target) return false;
  return [...String(longTitle || '').matchAll(/:|\s[-–—]\s/g)]
    .some((m) => coreTitle(String(longTitle).slice(0, m.index)) === target);
}

function pageNamesMarket(html, pageTitle, category) {
  const signal = detectPageMarketSignal(html, pageTitle);
  if (signal) return signal.category === category && signal.strength !== 'boilerplate';
  // "Read Reviews for Broadway's X": Playbill's possessive headline.
  return category === 'broadway'
    && /(?<!off[\s-]?)\bbroadway(?:['’]|&#0*39;|&rsquo;)s\s/i.test(String(pageTitle || ''));
}

function isSameWorkOtherMarketPage({ html, pageTitle, show, sibling, shows } = {}) {
  if (!html || !show || !show.title || !show.category || !sibling) return false;
  const siblings = (shows || defaultShows()).filter((s) => s && typeof s.title === 'string' && coreTitle(s.title) === sibling);
  if (!siblings.length || siblings.some((s) => !s.category || s.category === show.category)) return false;
  if (!siblings.every((s) => isSubtitledForm(s.title, show.title))) return false;
  if (!pageNamesMarket(html, pageTitle, show.category)) return false;
  const opening = Date.parse(show.openingDate || show.previewsStartDate);
  const published = Date.parse(require('./article-extractor').extractPublishDate(html, undefined, { strictMetadata: true }));
  return Number.isFinite(opening) && Number.isFinite(published)
    && published >= opening - DAYS_BEFORE * DAY_MS && published <= opening + DAYS_AFTER * DAY_MS;
}

module.exports = { isSameWorkOtherMarketPage, isSubtitledForm };
