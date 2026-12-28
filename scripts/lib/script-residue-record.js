'use strict';
const { preserveTrimBreadcrumb } = require('./trim-breadcrumb');
/**
 * One stored review record with its script/style residue cut (BRO-9639). Used by
 * scripts/strip-script-residue.js. Pure, no I/O. Tests: script-residue-record.test.mjs.
 *
 * The score, pull quote and multi-show verdict were computed on the contaminated text, so:
 * a scored file is queued for a rescore, a pull quote no longer in the text is cleared, and an
 * isMultiShowReview flag is dropped only when the cleaned text no longer reads as a roundup.
 */

const { stripScriptResidue } = require('./script-residue');
const { markRescoreNeeded } = require('./rescore-flagging');
const { isScoreable } = require('./is-scoreable');

const TRIM_REASON = 'script/style residue removed (BRO-9639)';
const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();

/** The record with residue cut, or null when nothing changes or the record is locked. */
function stripRecord(d, at, { detectMultiShow } = {}) {
  if (typeof d.fullText !== 'string' || !d.fullText || d._locked === true) return null;
  const text = stripScriptResidue(d.fullText);
  if (text === d.fullText || !text) return null;
  const out = { ...d, fullText: text };
  const words = text.split(/\s+/).filter(Boolean).length;
  for (const f of ['textWordCount', 'wordCount']) if (typeof out[f] === 'number') out[f] = words;
  if (out.llmPullQuote && !norm(text).includes(norm(out.llmPullQuote))) out.llmPullQuote = null;
  if (out.isMultiShowReview === true && typeof detectMultiShow === 'function') {
    const m = detectMultiShow(text, out.showId);
    if (!m || !m.detected) {
      delete out.isMultiShowReview;
      delete out.multiShowReason;
      out.multiShowClearedBy = { reason: TRIM_REASON, at };
    }
  }
  const scored = out.assignedScore != null || out.llmScore != null || out.scoreStatus === 'SCORED';
  // Only a file the scorer would take: a rejected or excluded one would sit flagged forever.
  if (scored && isScoreable(out, null)) {
    markRescoreNeeded(out, TRIM_REASON, at, { requeue: true });
    delete out.rescoreCompletedAt;
  }
  out.fullTextTrimmed = preserveTrimBreadcrumb(d.fullTextTrimmed, { reason: TRIM_REASON, fromLength: d.fullText.length, toLength: text.length, at });
  return out;
}

module.exports = { stripRecord, TRIM_REASON };
