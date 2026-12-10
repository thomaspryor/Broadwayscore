'use strict';

const { approvedFixStillBound } = require('./approved-fix-flag');

// Match exclusion-field semantics: deleting a false/null flag is a no-op.
const normalized = (v) => v == null || v === false || v === '' ? null : v;

/** The newest approved-fix stamp for `field` that still describes this record's content, else null. */
function latestBoundApproval(record, field) {
  let latest = null;
  for (const stamp of Array.isArray(record?.approvedFixes) ? record.approvedFixes : []) {
    if (!stamp || stamp.field !== field || !Object.hasOwn(stamp, 'newValue')) continue;
    if (!latest || String(stamp.at || '') >= String(latest.at || '')) latest = stamp;
  }
  return latest && approvedFixStillBound(latest, record) ? latest : null;
}

/** Scheduled writers must respect the newest approval about this content. */
function canChangeApprovedField(record, field, nextValue) {
  if (record?._locked === true) return false;
  const latest = latestBoundApproval(record, field);
  return !latest || normalized(latest.newValue) === normalized(nextValue);
}

/**
 * True when the record's current, non-empty `field` value is exactly what the
 * newest bound approval set (BRO-7174). Heuristic "this pointer looks stale"
 * checks treat it like protectedFields: a human approved this pointer for this
 * content, so a url-mismatch heal must not clear it.
 */
function holdsApprovedValue(record, field) {
  const current = normalized(record?.[field]);
  if (current == null) return false;
  const latest = latestBoundApproval(record, field);
  return !!latest && normalized(latest.newValue) === current;
}

/** Recovery clears both flags, so a held approval on either blocks the write. */
function canRecoverReview(record) {
  return canChangeApprovedField(record, 'wrongShow', null)
    && canChangeApprovedField(record, 'wrongProduction', null);
}

/** The canonical is cleared; the other member must retain its pointer at it. */
function canRepairCircularPair(canonical, loser, canonicalFile) {
  return canChangeApprovedField(canonical, 'duplicateOf', null)
    && canChangeApprovedField(loser, 'duplicateOf', canonicalFile);
}

/**
 * Boolean exclusion flags whose approved `true` the write guard pins (BRO-8953).
 * duplicateOf / crossOutletDuplicate are left out on purpose: their approved
 * values are legitimately cleared by heals the drift audit already explains
 * (target excluded or missing, crossOutletVerified), see approved-fix-drift.js.
 */
const PINNED_EXCLUSION_FIELDS = ['wrongShow', 'wrongProduction', 'isNonReview', 'isRoundupArticle'];

// The exemption a clearing writer stamps next to the clear. Left in place it
// would keep the review included even with the flag pinned back, so a pin also
// rolls back an override this same write introduced (one already on disk was
// there before, and is a separate decision).
const CLEAR_OVERRIDE_FIELDS = {
  wrongShow: ['wrongShowOverride', 'wrongShowOverrideAt', 'wrongShowOverrideReason'],
  wrongProduction: ['wrongProductionOverride', 'wrongProductionOverrideReason', 'wrongProductionOverrideSetAt', 'wrongProductionOverrideSetBy'],
  isNonReview: ['nonReviewOverride', 'nonReviewOverrideAt'],
  isRoundupArticle: [],
};

/**
 * BRO-8953: keep an approved exclusion on an in-place write. Every writer that
 * cleared one (reverify-stale-cv-promoted.js twice, BRO-8485 / BRO-8888) had to
 * opt in to canChangeApprovedField, and each new writer forgot. safeWriteReview
 * calls this on every write over an existing file, so the rule holds for writers
 * that do not know about approvals.
 *
 * `incoming` is the record about to be written (mutated in place); `disk` is the
 * record on disk (its stamps count too, in case the writer dropped them). Only a
 * stamp that set the flag `true` and still binds to the INCOMING content pins:
 * a new url or body is new content, which the approval never judged (BRO-6676).
 * A newer approved stamp (the executor writing a new verdict) wins by `at`.
 * Returns [{ field, fixId, was }] for each flag put back.
 */
function pinApprovedExclusions(incoming, disk) {
  if (!incoming || typeof incoming !== 'object') return [];
  const stamps = [
    ...(Array.isArray(disk?.approvedFixes) ? disk.approvedFixes : []),
    ...(Array.isArray(incoming.approvedFixes) ? incoming.approvedFixes : []),
  ];
  if (stamps.length === 0) return [];
  const view = { ...incoming, approvedFixes: stamps };
  const pinned = [];
  for (const field of PINNED_EXCLUSION_FIELDS) {
    const latest = latestBoundApproval(view, field);
    if (!latest || latest.newValue !== true || incoming[field] === true) continue;
    pinned.push({ field, fixId: latest.fixId || null, was: incoming[field] === undefined ? null : incoming[field] });
    incoming[field] = true;
    if (!disk?.[CLEAR_OVERRIDE_FIELDS[field][0]]) {
      for (const k of CLEAR_OVERRIDE_FIELDS[field]) {
        if (incoming[k] !== undefined && incoming[k] !== null) incoming[k] = disk && disk[k] !== undefined ? disk[k] : null;
      }
    }
    const reasonField = `${field}Reason`;
    if (!incoming[reasonField]) {
      const reasonStamp = latestBoundApproval(view, reasonField);
      const reason = (reasonStamp && reasonStamp.newValue) || (disk && disk[reasonField]);
      if (reason) incoming[reasonField] = reason;
    }
  }
  return pinned;
}

module.exports = { canChangeApprovedField, canRecoverReview, canRepairCircularPair, holdsApprovedValue, latestBoundApproval, pinApprovedExclusions, PINNED_EXCLUSION_FIELDS };
