'use strict';
/**
 * hidden-review-text.js (BRO-10339): the article of a hidden review we never stored, so the hidden-sibling vote has
 * something to read. The collector skips every review hidden as another production, so one hidden before it was
 * downloaded stayed hidden for good (1,861 with an address, 2026-12-30). This only stores text: the flag stays on and
 * the vote decides.
 */
const { extractArticleTextFromUrl } = require('./article-extractor');
const { stripTrailingJunk } = require('./text-cleaning');
const { isolateMultiShowSection, sectionCriticFor } = require('./multi-show-section-extract');
const { hasRegistrationWallTail } = require('./paywall-detector');
const { isGarbageContent, matchesCritic } = require('./content-quality');
const { readPageByline } = require('./page-byline');
const { archiveCopyDisposition } = require('./fetch-archive-fallback');
const { isRoundupUrl } = require('./review-guards');
const { isSoft404Body } = require('./soft-404-body');
const { pageMentionsShowTitle } = require('./submission-show-match');
const { urlKey } = require('./orphan-production-clusters');
const { MIN_BODY, FETCH_STAMP } = require('./hidden-sibling-refile');

/**
 * @param {{html:string|null, via:string|null}} page  from fetchWithArchiveFallback
 * @returns {{text?:string, why:string}} why 'ok', or why the page holds no usable article
 */
function readArticle({ html, via }, { url, critic, title, outletId }) {
  if (isRoundupUrl(url).isRoundup) return { why: 'round-up' };
  if (typeof html !== 'string' || html.length < 500) return { why: 'no-page' };
  const iso = isolateMultiShowSection(url, stripTrailingJunk(extractArticleTextFromUrl(html, url, critic) || ''), title, []);
  const text = iso.action === 'refuse' ? '' : String(iso.text || '').trim();
  if (text.length < MIN_BODY) return { why: 'no-article' };
  if (hasRegistrationWallTail(text)) return { why: 'paywall' };
  if (isSoft404Body(text) || isGarbageContent(text).isGarbage) return { why: 'not-an-article' };
  if (!pageMentionsShowTitle(text, title)) return { why: 'never-names-the-show' };
  if (archiveCopyDisposition({ viaArchive: via === 'archive', textLength: text.length }) !== 'ok') return { why: 'thin-archive-copy' };
  // An address can come to hold another critic's review of the same title.
  if (critic && !/^unknown$/i.test(critic)) {
    const page = readPageByline({ html, text, url, outletId });
    const section = sectionCriticFor(url, iso, page.bylineConflict ? null : page.criticName);
    if (section.criticName ? !matchesCritic(section.criticName, critic) : section.creditsSection) return { why: 'another-critic' };
  }
  return { why: 'ok', text };
}

/**
 * The review with what the page gave. Still hidden. The page's own date is not taken: a site move re-dates old pages, and
 * a date would excuse the review from the stricter proof an undated one needs.
 */
function withArticle(d, got, now = Date.now()) {
  const at = new Date(now).toISOString();
  const last = d[FETCH_STAMP] || {};
  const url = urlKey(d.url);
  const next = { ...d, [FETCH_STAMP]: { at, url, result: got.why, tries: last.url === url ? (last.tries || 0) + 1 : 1, ...(got.via === 'archive' && { via: 'archive' }) } };
  if (got.why !== 'ok') return next;
  return Object.assign(next, { fullText: got.text, textFetchedAt: at, incompleteReason: null });
}

module.exports = { readArticle, withArticle };
