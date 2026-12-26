'use strict';

/**
 * wrongProduction clears a script wrote before scripts signed them (BRO-9994).
 *
 * A clear with no wrongProductionOverrideSetBy reads as a person's verdict, so a
 * correction plan is refused. Two scripts wrote unsigned clears in Apr-May 2026,
 * and each left a mark only it leaves:
 *   - backfill-outlet-from-sitemap.js: its ingestSource (157 records, cleared on a
 *     slug + year match; An Act of God 2016 counted a review of the 2015 run).
 *   - clear-stale-wrong-production-flags.js: its fixed note text (175 records).
 * Any sign that a person later vouched for the record makes the clear theirs.
 *
 * Pure and dependency-free: review-provenance.js must not pull in the write guard.
 */

const BACKFILL_SOURCE = 'backfill-outlet-from-sitemap';
const SWEEP_NOTE_RE = /^\[\d{4}-\d{2}-\d{2} cleared stale wrongProduction — predicate \+ Sonnet \(high-conf\) confirmed real review of /;

const isBackfillRecord = (d) => !!d && d.ingestSource === BACKFILL_SOURCE;
const isSweepNote = (d) => typeof d.wrongProductionClearedNote === 'string' && SWEEP_NOTE_RE.test(d.wrongProductionClearedNote.trim());

/**
 * Did a person vouch for this record after the script wrote it? Manual ingest
 * (manual-review-fields.js) sets the override, allowCrossMarket and
 * nonReviewManualClear without signing or changing ingestSource; an approved
 * plan leaves an approvedFixes entry; a hand clear leaves a note.
 */
function hasPersonClearSignal(d) {
  if (!d) return false;
  // On a clear a script signed, the override and the note are that script's own.
  const scriptSigned = /\.js\b/.test(String(d.wrongProductionOverrideSetBy || ''));
  if ((d.wrongProductionOverride === true && !scriptSigned) || d.allowCrossMarket === true
    || d.nonReviewManualClear === true || d.humanReviewedWrongProduction === true
    || d.humanReviewScore != null || d.manualReviewedBy || d.manuallyVerified === true
    || d.humanReviewedEarlyPublish === true) return true;
  if (!scriptSigned && typeof d.wrongProductionClearedNote === 'string' && d.wrongProductionClearedNote.trim() && !isSweepNote(d)) return true;
  return (Array.isArray(d.approvedFixes) ? d.approvedFixes : []).some((f) => f
    && ((f.field === 'wrongProductionManualClear' && f.newValue === true)
      || (f.field === 'wrongProduction' && f.newValue !== true)));
}

/** A backfill record a person vouched for later: manual ingest leaves the script's signature in place. */
const isVouchedBackfillRecord = (d) => isBackfillRecord(d) && hasPersonClearSignal(d);

/** True when an unsigned wrongProductionManualClear is provably one of the two scripts' own. */
function isUnstampedScriptClear(d) {
  if (!d || d.wrongProductionManualClear !== true) return false;
  if (typeof d.wrongProductionOverrideSetBy === 'string' && d.wrongProductionOverrideSetBy.trim()) return false;
  if (hasPersonClearSignal(d)) return false;
  return isBackfillRecord(d) || isSweepNote(d);
}

/**
 * The backfill also stamped "a person checked this" (humanReviewedWrongProduction:
 * false) and allowEarlyDate:true. Either one alone makes the rebuild ignore a
 * wrongProduction flag, so retracting its clear must retract these too.
 * @returns {string[]} the fields present on this record that the backfill wrote
 */
function backfillClearCompanions(d) {
  if (!isBackfillRecord(d) || hasPersonClearSignal(d)) return [];
  const out = [];
  if (d.humanReviewedWrongProduction === false) out.push('humanReviewedWrongProduction');
  if (d.allowEarlyDate === true) out.push('allowEarlyDate');
  return out;
}

module.exports = { isUnstampedScriptClear, backfillClearCompanions, isVouchedBackfillRecord };
