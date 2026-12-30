'use strict';
/**
 * hidden-review-text.js (BRO-10339): the article of a hidden review we never stored, so the hidden-sibling vote has
 * something to read. The collector skips every review hidden as another production, so one hidden before it was
 * downloaded stayed hidden for good (1,861 with an address, 2026-12-30). This only stores text: the flag stays on and
 * the vote decides.
 */
const { extractArticleTextFromUrl, extractPublishDate } = require('./article-extractor');
const { stripTrailingJunk } = require('./text-cleaning');
const { isolateMultiShowSection } = require('./multi-show-section-extract');
const { hasRegistrationWallTail } = require('./paywall-detector');
const { isGarbageContent } = require('./content-quality');
const { isSoft404Body } = require('./soft-404-body');
const { pageMentionsShowTitle } = require('./submission-show-match');
const { urlKey } = require('./orphan-production-clusters');
const { MIN_BODY, FETCH_STAMP, isUndated } = require('./hidden-sibling-refile');

/** @returns {{text?:string, date?:string, why:string}} why 'ok', or why the page holds no usable article */
function readArticle(html, { url, critic, title }) {
  if (typeof html !== 'string' || html.length < 500) return { why: 'no-page' };
  const iso = isolateMultiShowSection(url, stripTrailingJunk(extractArticleTextFromUrl(html, url, critic) || ''), title, []);
  const text = iso.action === 'refuse' ? '' : String(iso.text || '').trim();
  if (text.length < MIN_BODY) return { why: 'no-article' };
  if (hasRegistrationWallTail(text)) return { why: 'paywall' };
  if (isSoft404Body(text) || isGarbageContent(text).isGarbage) return { why: 'not-an-article' };
  if (!pageMentionsShowTitle(text, title)) return { why: 'never-names-the-show' };
  return { why: 'ok', text, date: extractPublishDate(html, url, { strictMetadata: true }) || null };
}

/** The review with what the page gave. Still hidden. */
function withArticle(d, got, now = Date.now()) {
  const at = new Date(now).toISOString();
  const next = { ...d, [FETCH_STAMP]: { at, url: urlKey(d.url), result: got.why } };
  if (got.why !== 'ok') return next;
  Object.assign(next, { fullText: got.text, textFetchedAt: at, incompleteReason: null });
  if (got.date && isUndated(d)) next.publishDate = got.date;
  return next;
}

module.exports = { readArticle, withArticle };
