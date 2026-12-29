'use strict';
/**
 * Gap-fill a review record's publishDate from the fetched page's own metadata
 * (article:published_time, the main-article JSON-LD), never from the URL
 * (BRO-5859). recover-wayback-reviews.js wrote archived NYT texts with the
 * archived HTML in hand but never read its date: 19 complete NYT reviews
 * shipped undated.
 *
 * `notAfter` (YYYY-MM-DD, optional) bounds the date: an archive snapshot taken
 * on day D cannot hold a page published after D.
 * `show` is the shows.json record: a date in the future or implausible for that production is not stored.
 * `source` is the dateSource to stamp (publish-date-provenance.js: 'html-archive'
 * for an archived copy, 'html-page' for the live page).
 * Returns the date set, or null. Mutates `data` only when it sets one.
 */
const { extractPublishDateFromHtml } = require('./html-publish-date');

function fillPublishDateFromHtml(data, html, { url, source, notAfter, show = null } = {}) {
  if (!data || data.publishDate || !html || typeof html !== 'string') return null;
  // BRO-9312: the full page reader (metadata, then the visible dateline). The metadata-only reader left
  // every outlet that only prints its date (LSA, Chortle, Theatrely) undated.
  const date = extractPublishDateFromHtml(html, url || data.url || '');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (notAfter && date > notAfter) return null;
  if (require('./gap-acceptance').dateWriteRefusal(date, data, show)) return null;
  data.publishDate = date;
  data.dateSource = source || 'html-page';
  data.dateReadAt = new Date().toISOString(); // BRO-9922
  return date;
}

/** archive.org timestamp (20251009122353) → 2025-10-09, else null. */
function waybackTimestampDate(ts) {
  const m = String(ts || '').match(/^(\d{4})(\d{2})(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

module.exports = { fillPublishDateFromHtml, waybackTimestampDate };
