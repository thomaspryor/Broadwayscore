'use strict';

/**
 * approved-fix-flag.js: read-only check for a flag a human-approved data plan
 * set. Lives apart from review-field-edit.js (which requires the write guard)
 * so read-only callers such as wrong-production-autoclear.js keep a write-free
 * require graph (safe-form-allowlist.test.mjs, BRO-5166).
 */

const crypto = require('crypto');

/**
 * The content an approver judged: the review's url plus its body (fullText, or
 * the aggregator excerpts when there is no body yet). BRO-6676 (The Heart,
 * 2026-10-30): bro-4953 flagged placeholder excerpts wrongShow on 10-10; the
 * real NYT/NYTG/TheaterMania reviews landed on the same files on 10-29 and the
 * lock kept hiding them, because it never knew what it had judged.
 */
function approvedFixBinding(record) {
  const r = record || {};
  // Scheme, www, query, fragment and trailing slash are cosmetic: an https upgrade
  // or tracking parameter is the same article (url-change-invariant agrees).
  const url = typeof r.url === 'string'
    ? r.url.trim().replace(/^https?:\/\/(?:www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase()
    : '';
  const text = typeof r.fullText === 'string' ? r.fullText.replace(/\s+/g, ' ').trim().toLowerCase() : '';
  // Aggregator excerpts and metaExcerpt churn on their own (DTLI, Playbill, a
  // refresh) without changing what the human judged, so a record with no body
  // binds to its url alone ('excerpt-only'); a real body binds to its
  // whitespace/case-normalized hash.
  return {
    url,
    contentHash: text ? crypto.createHash('sha1').update(text).digest('hex').slice(0, 16) : 'excerpt-only',
  };
}

/** True when an approved-fix entry still describes the record's current content. */
function approvedFixStillBound(entry, record) {
  if (!entry || !entry.boundTo) return true; // legacy entry: no binding was recorded
  const now = approvedFixBinding(record);
  return entry.boundTo.url === now.url && entry.boundTo.contentHash === now.contentHash;
}

/**
 * True when an approved fix (a human-approved data plan) set `field` to true on
 * this record AND the content it judged is still the record's content. Heuristic
 * clearers check this so they never undo a human verdict (BRO-4599:
 * flag-combined-reviews.js re-clearing a human wrongShow flag), but a verdict
 * about placeholder content stops binding once the url or body changes
 * (BRO-6676).
 */
function hasApprovedFlag(record, field) {
  return Array.isArray(record && record.approvedFixes)
    && record.approvedFixes.some((f) => f && f.field === field && f.newValue === true
      && approvedFixStillBound(f, record));
}

/**
 * True when an approved fix CLEARED `field` (set it false) on this record and the
 * content it judged is still the record's content. Heuristic flaggers check this
 * so a human "this flag was wrong" verdict is not re-flagged by the same heuristic
 * (BRO-6716: bro-6716-g cleared New Statesman's fullTextWrongAuthor on 11-02;
 * apply-audit-flags.js set it again on 11-06 from a sidebar byline, and the review
 * left the site a second time).
 */
function hasApprovedClear(record, field) {
  return Array.isArray(record && record.approvedFixes)
    && record.approvedFixes.some((f) => f && f.field === field && f.newValue === false
      && approvedFixStillBound(f, record));
}

/**
 * The held-out settler's model vote (settle-held-out-reviews.js, settle-hidden-sibling-reviews.js) read exactly this
 * url and text and every answer said "a review of this production", and nothing has changed the flag since. Stronger
 * than a bare clear, which does not say what was read (BRO-9676, BRO-10241). Needs the binding, unlike a legacy entry.
 * A vote about another page does not travel with a later refile: `judgedShowId` is recorded since 2026-12-30.
 */
function votedReviewOfThisRun(record, showId = null) {
  if (!record || !record.fullText || record.wrongProduction === true) return false;
  const last = (record.approvedFixes || []).filter((f) => f && f.field === 'wrongProduction').pop();
  if (!last || last.by !== 'held-out-settler' || last.newValue !== false || !last.boundTo || !approvedFixStillBound(last, record)) return false;
  if (showId && last.judgedShowId && last.judgedShowId !== showId) return false;
  // Two shapes on file: {openai: 'review', gemini: 'review'} and the older tally {review: 3}.
  let yes = 0;
  for (const [k, v] of Object.entries(last.votes || {})) {
    if (v === 'review') yes += 1;
    else if (k === 'review' && Number(v) > 0) yes += Number(v);
    else return false;
  }
  return yes >= 2;
}

/** True for a plan action or an approvedFixes entry that puts a held-out review back (wrong show / wrong production cleared). */
const RELEASE_VALUES = { wrongShow: [false, null], wrongProduction: [false, null], wrongShowManualClear: [true], wrongProductionManualClear: [true] };
function isReleaseFix(fix) {
  return !!fix && Object.hasOwn(RELEASE_VALUES, fix.field) && RELEASE_VALUES[fix.field].includes(fix.newValue);
}

module.exports = { isReleaseFix, votedReviewOfThisRun, hasApprovedFlag, hasApprovedClear, approvedFixBinding, approvedFixStillBound };
