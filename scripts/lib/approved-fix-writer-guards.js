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

// Exemptions readers honour over the flag (review-guards.js: override and manual
// clear both count as "cleared"). A writer that adds one next to an approved flag
// undoes the verdict as surely as clearing it, so a write that introduces one is
// rolled back. The first entry is the switch; the rest are its breadcrumbs. A
// person who means it approves the exemption field itself (a newer stamp on it),
// which the drift audit already explains.
const EXEMPTION_FIELDS = {
  wrongShow: [
    ['wrongShowOverride', 'wrongShowOverrideAt', 'wrongShowOverrideReason'],
    ['wrongShowManualClear'],
  ],
  wrongProduction: [
    ['wrongProductionOverride', 'wrongProductionOverrideReason', 'wrongProductionOverrideSetAt', 'wrongProductionOverrideSetBy'],
    ['wrongProductionManualClear'],
  ],
  isNonReview: [
    ['nonReviewOverride', 'nonReviewOverrideAt'],
    ['nonReviewManualClear'],
  ],
  isRoundupArticle: [],
};

// Where each flag's reason lives (roundups use roundupArticleReason, not isRoundupArticleReason).
const REASON_FIELDS = {
  wrongShow: ['wrongShowReason'],
  wrongProduction: ['wrongProductionReason', 'wrongProductionNote'],
  isNonReview: ['isNonReviewReason'],
  isRoundupArticle: ['roundupArticleReason'],
};

const present = (v) => v !== undefined && v !== null && v !== false && v !== '';
const stampKey = (e) => `${e && e.fixId}|${e && e.field}|${e && e.at}`;

/**
 * BRO-8953: keep an approved exclusion on an in-place write. Every writer that
 * undid one (reverify-stale-cv-promoted.js twice, BRO-8485 / BRO-8888) had to
 * opt in to canChangeApprovedField, and each new writer forgot. safeWriteReview
 * calls this on every write over an existing file, so the rule holds for writers
 * that do not know about approvals.
 *
 * `incoming` is the record about to be written (mutated in place); `disk` is the
 * record on disk. The pin fires only when the DISK copy still carries the flag
 * and the newest approved stamp for it (disk and incoming stamps together, by
 * `at`) set it true and still binds to the incoming content: a new url or body
 * is content the approval never judged (BRO-6676), and a record whose flag is
 * already off on disk (a move to the right production, review-file-move.js) is
 * not re-flagged. Stamps the writer dropped are written back.
 * Returns [{ field, fixId, was }] for each flag kept (was = what the writer sent,
 * or 'exemption' when the flag stayed but an override/manual clear was added).
 */
function pinApprovedExclusions(incoming, disk) {
  if (!incoming || typeof incoming !== 'object' || !disk || typeof disk !== 'object') return [];
  const diskStamps = Array.isArray(disk.approvedFixes) ? disk.approvedFixes : [];
  if (diskStamps.length === 0) return [];
  const inStamps = Array.isArray(incoming.approvedFixes) ? incoming.approvedFixes : [];
  const seen = new Set(inStamps.map(stampKey));
  const merged = [...inStamps, ...diskStamps.filter((e) => !seen.has(stampKey(e)))];
  const view = { ...incoming, approvedFixes: merged };
  const pinned = [];
  for (const field of PINNED_EXCLUSION_FIELDS) {
    if (disk[field] !== true) continue;
    const latest = latestBoundApproval(view, field);
    if (!latest || latest.newValue !== true) continue;
    let touched = false;
    if (incoming[field] !== true) {
      pinned.push({ field, fixId: latest.fixId || null, was: incoming[field] === undefined ? null : incoming[field] });
      incoming[field] = true;
      touched = true;
      for (const r of REASON_FIELDS[field]) if (!incoming[r] && disk[r]) incoming[r] = disk[r];
    }
    for (const group of EXEMPTION_FIELDS[field]) {
      const [sw] = group;
      if (present(disk[sw]) || !present(incoming[sw])) continue;
      const own = latestBoundApproval(view, sw);
      if (own && present(own.newValue) && String(own.at || '') >= String(latest.at || '')) continue;
      for (const k of group) if (incoming[k] !== undefined) incoming[k] = disk[k] !== undefined ? disk[k] : null;
      if (!touched) pinned.push({ field, fixId: latest.fixId || null, was: 'exemption' });
      touched = true;
    }
  }
  if (merged.length !== inStamps.length) incoming.approvedFixes = merged;
  return pinned;
}

/**
 * The whole pin step for a writer about to replace a review file: pinApprovedExclusions, plus the 'invalid' tier the
 * kept exclusion put on the disk copy. Both write paths call it: safeWriteReview, and persistReviewSnapshot, which
 * writes on its own and had no pin until BRO-9080. Mutates `incoming`; returns the pins.
 */
function keepApprovedExclusions(incoming, disk, { log = console.warn, name = '' } = {}) {
  const pinned = pinApprovedExclusions(incoming, disk);
  if (!pinned.length) return pinned;
  if (disk.contentTier === 'invalid' && incoming.contentTier !== 'invalid') {
    incoming.contentTier = 'invalid';
    if (disk.contentTierReason) incoming.contentTierReason = disk.contentTierReason;
  }
  log(`[review-write-guard] ${name}: kept approved exclusion ${pinned.map((p) => `${p.field}=true (fix ${p.fixId || '?'}, writer sent ${JSON.stringify(p.was)})`).join(', ')}`);
  return pinned;
}

module.exports = { keepApprovedExclusions, canChangeApprovedField, canRecoverReview, canRepairCircularPair, holdsApprovedValue, latestBoundApproval, pinApprovedExclusions, PINNED_EXCLUSION_FIELDS };
