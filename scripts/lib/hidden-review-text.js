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
const { extractPublishDateDetailed } = require('./html-publish-date');
const { htmlDateSourceFor } = require('./publish-date-provenance');

// "Liam O’Dell" is "Liam Odell", "Maureen Lee Lenker" is "Lee Lenker", and "The Stage" filed as the critic names no one.
const words = (s) => String(s || '').normalize('NFD').replace(/[^a-z\s-]/gi, '').toLowerCase().split(/[\s-]+/).filter(Boolean);
const endsWith = (long, short) => short.length > 1 && short.join() === long.slice(-short.length).join();
const samePerson = (a, b) => { const [x, y] = [words(a), words(b)]; return x.join('') === y.join('') || endsWith(x, y) || endsWith(y, x) || matchesCritic(a, b); };
const bare = (s) => words(s).join('').replace(/^the/, '');
/** The stored critic is no person: nobody, or the site's own name (with or without a region after it). */
const namesNobody = (critic, outletId) => {
  const [c, o] = [bare(critic), bare(outletId)];
  return !c || c === 'unknown' || c === o || (o.length > 5 && c.startsWith(o));
};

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
  if (!namesNobody(critic, outletId)) {
    const page = readPageByline({ html, text, url, outletId });
    const section = sectionCriticFor(url, iso, page.bylineConflict ? null : page.criticName);
    if (section.criticName ? !samePerson(section.criticName, critic) : section.creditsSection) return { why: 'another-critic' };
  }
  // Only a date the page marks as its own: one read off the visible page can be a recent-posts date (pageDatePreferringRecord).
  const dated = extractPublishDateDetailed(html, url);
  return { why: 'ok', text, ...(dated && !dated.method.startsWith('html-dateline') && { pageDate: dated.date }) };
}

/**
 * The review with what the page gave. Still hidden. The page's own date is not taken as the review's: a site move re-dates old
 * pages, and a date would excuse the review from the stricter proof an undated one needs. It waits on the stamp, which no
 * guard reads, until the vote has placed the review (datedByItsPage).
 */
function withArticle(d, got, now = Date.now()) {
  const at = new Date(now).toISOString();
  const last = d[FETCH_STAMP] || {};
  const url = urlKey(d.url);
  const next = { ...d, [FETCH_STAMP]: { at, url, result: got.why, tries: last.url === url ? (last.tries || 0) + 1 : 1, ...(got.via === 'archive' && { via: 'archive' }), ...(got.pageDate && { pageDate: got.pageDate }) } };
  if (got.why !== 'ok') return next;
  return Object.assign(next, { fullText: got.text, textFetchedAt: at, incompleteReason: null });
}

/**
 * BRO-9312: a review the vote has just put on a page, with the date its own page printed when it was downloaded; that date
 * was dropped before. Only for an undated review whose address and text are still the downloaded ones, and only a date
 * every other writer would accept for this production. Reviews placed without one wait for the daily backfill-review-dates.js.
 * @returns {object|null} the dated record, or null when there is no such date
 */
function datedByItsPage(d, show) {
  const s = d[FETCH_STAMP];
  if (d.publishDate || !s || !s.pageDate || s.url !== urlKey(d.url) || d.textFetchedAt !== s.at) return null;
  if (require('./gap-acceptance').backfillDateRefusal(s.pageDate, d, show)) return null;
  return { ...d, publishDate: s.pageDate, dateSource: htmlDateSourceFor(s.via || 'direct') };
}

module.exports = { readArticle, withArticle, datedByItsPage };
