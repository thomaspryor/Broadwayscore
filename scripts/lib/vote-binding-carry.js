'use strict';
/**
 * vote-binding-carry.js (BRO-10359): a verdict the models gave on a review's text stays valid when we only clean that text.
 *
 * Every settler and approved fix binds its verdict to a hash of the text it read, so a refetched or replaced text re-opens
 * the question. Our own cleanups (a tag footer, leaked HTML) changed the hash too: on Dec 31 2026 one footer removal
 * reopened votes that had been 3-0 two days earlier, and two of those reviews came back on the morning digest as unsettled.
 *
 * Carried only when all hold: the url is unchanged, this write records a new cut (`fullTextTrimmed`), nearly every word
 * left was already there in the same order, and at least MIN_KEPT of the text remains (less when the cut was leaked page code). A cut that picks one show's section
 * out of a longer page (Theatre Record) is another text about possibly another show, so it still re-opens the vote.
 *
 * Only a decision that kept the review carries: a "review" vote, a rating that was read, a cleared flag. One that hid it, or
 * that never got settled (split, kept unscored, a failure count), may have been caused by the very junk that was removed,
 * so the cleaned text is asked once more. The caller is safeWriteReview. Pure.
 */
const { approvedFixBinding } = require('./approved-fix-flag');

const MIN_KEPT = 0.85;
// Leaked page code is a lot of characters and no sentence of the review (Metro Weekly: 42% of the page, BRO-9639).
const CODE_RESIDUE_RE = /script\/style/i;
const MIN_KEPT_CODE = 0.5;
const MIN_FROM_ORIGINAL = 0.98;
const NEW_SECTION_RE = /theatre-record|\b(?:own )?section\b|replaced/i;
const KEPT_VERDICTS = new Set(['review', 'kept-live', 'split-kept-live', 'kept', 'confirmed', 'corrected']);
const EXCLUSION_FIELDS = new Set(['wrongShow', 'wrongProduction', 'isNonReview', 'nonReviewFlag', 'isRoundupArticle', 'showNotMentioned', 'fabricatedEntry', 'wrongAttribution']);
/** Did this stamp keep the review (or set a plain fact), rather than hide it or give up? */
function keptTheReview(stamp) {
  if (stamp.failures) return false;
  if (Object.hasOwn(stamp, 'field')) return !(EXCLUSION_FIELDS.has(stamp.field) && stamp.newValue);
  return KEPT_VERDICTS.has(stamp.verdict ?? stamp.result);
}
const words = (t) => String(t || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

/** Is `after` the text of `before` with some parts cut out? */
function onlyCut(before, after, minKept = MIN_KEPT) {
  const a = words(before);
  const b = words(after);
  if (!b.length || b.length < a.length * minKept || b.length > a.length) return false;
  let i = 0;
  let found = 0;
  for (const w of b) {
    const at = a.indexOf(w, i);
    if (at === -1) continue; // an entity decoded, a word joined
    found++;
    i = at + 1;
  }
  return found >= b.length * MIN_FROM_ORIGINAL;
}

/**
 * Re-point every kept-the-review verdict in `next` that was bound to `prev`'s text at the cleaned text. Mutates `next`.
 * @returns {number} verdicts carried
 */
function carryVotesOverCut(prev, next) {
  if (!prev || !next || typeof prev.fullText !== 'string' || typeof next.fullText !== 'string' || prev.fullText === next.fullText) return 0;
  const cut = next.fullTextTrimmed;
  if (!cut || typeof cut !== 'object' || JSON.stringify(cut) === JSON.stringify(prev.fullTextTrimmed) || NEW_SECTION_RE.test(String(cut.reason || ''))) return 0;
  const was = approvedFixBinding(prev);
  const now = approvedFixBinding(next);
  if (was.url !== now.url || was.contentHash === now.contentHash || was.contentHash === 'excerpt-only' || now.contentHash === 'excerpt-only') return 0;
  if (!onlyCut(prev.fullText, next.fullText, CODE_RESIDUE_RE.test(String(cut.reason || '')) ? MIN_KEPT_CODE : MIN_KEPT)) return 0;
  let carried = 0;
  const from = `${was.url}|${was.contentHash}`;
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    const b = o.boundTo && keptTheReview(o) ? o.boundTo : null;
    // A settler's key is "url|hash", sometimes with more after it (hidden-sibling-refile: the show's runs).
    if (typeof b === 'string' && (b === from || b.startsWith(`${from}|`))) { o.boundTo = `${now.url}|${now.contentHash}${b.slice(from.length)}`; carried++; }
    else if (b && typeof b === 'object' && b.url === was.url && b.contentHash === was.contentHash) { o.boundTo = { ...b, contentHash: now.contentHash }; carried++; }
    for (const k of Object.keys(o)) if (k !== 'boundTo') walk(o[k]);
  };
  walk(next);
  return carried;
}

module.exports = { MIN_KEPT, onlyCut, keptTheReview, carryVotesOverCut };
