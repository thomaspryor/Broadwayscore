/**
 * Opening-night discovery prefetch (BRO-4933).
 *
 * discover-opening-night-reviews.js used to write the SERP hit as an empty
 * stub (fullText null, "not_attempted") and rely on a later collect pass. In
 * the opening window that left e.g. the Evening Standard Rent review
 * unscored for hours. Fetch the body in the same run, with the same
 * fetchPage + extractArticleTextFromUrl path as ingest-review-from-url.js,
 * and take the byline from the page (JSON-LD author etc.) so the file is not
 * named --unknown.
 *
 * Failure is non-fatal: the caller falls back to the old empty stub.
 */

'use strict';

const MIN_BODY_CHARS = 200;

function outletEntryFor(outletId) {
  try { return (require('../../data/outlet-registry.json').outlets || {})[outletId]; } catch { return undefined; }
}

/**
 * @param {string} url
 * @param {Object} [opts]
 * @param {Function} [opts.fetchPageFn] - (url, {source}) => {content|html|body} | string
 * @param {string} [opts.criticName] - byline guessed from the SERP title
 * @param {string} [opts.outletId] - canonical outlet id; unregistered outlets are not prefetched
 *   (the writer's unknown-outlet guard only refuses text-less files, so body text would defeat it)
 * @param {string} [opts.showId] - for multi-show post section isolation
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{fullText: string|null, publishDate: string|null, criticName: string|null, html?: string, sectionOfPage?: boolean}>}
 */
async function prefetchDiscoveredArticle(url, opts = {}) {
  const empty = { fullText: null, publishDate: null, criticName: opts.criticName || null };
  // BRO-4458: an unfetchable /goto redirect would burn every fetch tier for nothing.
  if (require('./unresolvable-url').isUnresolvableRedirectUrl(url)) return empty;
  if (opts.outletId !== undefined) {
    let registry = {};
    try { registry = require('../../data/outlet-registry.json').outlets || {}; } catch { registry = {}; }
    if (!opts.outletId || opts.outletId === 'unknown' || !registry[opts.outletId]) return empty;
  }
  const fetchPageFn = opts.fetchPageFn || require('./scraper').fetchPage;
  const { extractArticleTextFromUrl, extractPublishDate } = require('./article-extractor');
  const { extractByline } = require('./byline-extraction');
  const { stripTrailingJunk } = require('./text-cleaning');
  const { isolateMultiShowSectionForShowId, sectionCriticFor } = require('./multi-show-section-extract');
  const { resolveCritic } = require('./resolve-critic');
  const { htmlDateSourceFor } = require('./publish-date-provenance');
  let html;
  let method;
  try {
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('prefetch timeout')), opts.timeoutMs || 45000); });
    const r = await Promise.race([fetchPageFn(url, { source: 'opening-night-discovery' }), timeout]).finally(() => clearTimeout(timer));
    html = (r && (r.content || r.html || r.body)) || (typeof r === 'string' ? r : null);
    method = r && (r.source || r.method || r.fetchMethod);
  } catch {
    return empty;
  }
  if (!html || typeof html !== 'string' || html.length < 500) return empty;

  let text = '';
  let sectionOfPage = false; // the page then carries other shows' stars too (BRO-10032)
  let sectionCritic = { creditsSection: false, criticName: null };
  try {
    text = stripTrailingJunk(extractArticleTextFromUrl(html, url, opts.criticName || null) || '', require('./trailer-signatures').saveStripOutletId(opts.outletId)) || '';
    if (text && opts.showId) {
      const iso = isolateMultiShowSectionForShowId(url, text, opts.showId);
      sectionOfPage = iso.action === 'isolated' || iso.action === 'refuse';
      text = iso.action === 'refuse' ? '' : (iso.text || '');
      sectionCritic = sectionCriticFor(url, iso, null);
    }
  } catch { text = ''; }
  let publishDate = null;
  try { publishDate = extractPublishDate(html, url) || null; } catch { publishDate = null; }
  let byline = null;
  try { byline = extractByline(html, { outletId: opts.outletId }) || null; } catch { byline = null; }

  const hasBody = text.length >= MIN_BODY_CHARS;
  const serpName = opts.criticName && opts.criticName !== 'Unknown' ? opts.criticName : null;
  const resolved = resolveCritic({ criticArg: serpName, byline, outletEntry: outletEntryFor(opts.outletId) });
  // A Nine wrap item is credited to the section's own byline; null is Unknown, never the page byline.
  const criticName = sectionCritic.creditsSection ? sectionCritic.criticName : (resolved === 'Unknown' ? null : resolved);
  return {
    ...(sectionCritic.creditsSection ? { criticOverride: true } : {}),
    fullText: hasBody ? text : null,
    // The writer reads what the text loses: a star drawn as images (BRO-10032) and a subscriber wall.
    html,
    ...(sectionOfPage ? { sectionOfPage: true } : {}),
    publishDate,
    ...(publishDate ? { dateSource: htmlDateSourceFor(method), dateReadAt: new Date().toISOString() } : {}),
    criticName,
  };
}

/**
 * The date fields to store from a prefetch: the day, where it came from and when it was read. Without the last two
 * a day read off the page looks like a truncated UTC stamp to fix-utc-shifted-publish-dates.js (BRO-9922).
 */
function prefetchDateFields(pre) {
  if (!pre || !pre.publishDate) return {};
  return { publishDate: pre.publishDate, ...(pre.dateSource ? { dateSource: pre.dateSource, dateReadAt: pre.dateReadAt } : {}) };
}

/** Merge a prefetch result into the createOrMergeReviewFile input. */
function applyPrefetch(input, pre) {
  const out = { ...input, fields: { ...input.fields } };
  if (pre && pre.criticOverride) out.criticName = pre.criticName || 'Unknown';
  else if (pre && pre.criticName) out.criticName = pre.criticName;
  if (pre && pre.fullText) out.fields.fullText = pre.fullText;
  if (pre && pre.html) out.html = pre.html;
  if (pre && pre.sectionOfPage) out.sectionOfPage = true;
  Object.assign(out.fields, prefetchDateFields(pre));
  return out;
}

module.exports = { prefetchDiscoveredArticle, applyPrefetch, prefetchDateFields, MIN_BODY_CHARS };
