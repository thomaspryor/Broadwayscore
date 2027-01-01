'use strict';

const { approvedFixStillBound, approvedFixBinding } = require('./approved-fix-flag');
const { WRONG_PRODUCTION_PROVENANCE_FIELDS } = require('./wrongproduction-provenance');

// Match exclusion-field semantics: deleting a false/null flag is a no-op.
const normalized = (v) => v == null || v === false || v === '' ? null : v;

/** The newest approved-fix stamp for `field`, whatever content it was about, else null. */
function newestStamp(record, field) {
  let latest = null;
  for (const stamp of Array.isArray(record?.approvedFixes) ? record.approvedFixes : []) {
    if (!stamp || stamp.field !== field || !Object.hasOwn(stamp, 'newValue')) continue;
    if (!latest || String(stamp.at || '') >= String(latest.at || '')) latest = stamp;
  }
  return latest;
}

/** The newest approved-fix stamp for `field` that still describes this record's content, else null. */
function latestBoundApproval(record, field) {
  const latest = newestStamp(record, field);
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

/** The incoming stamps plus the ones only the disk copy has (a writer may have dropped them). */
function mergedStamps(incoming, disk) {
  const mine = Array.isArray(incoming.approvedFixes) ? incoming.approvedFixes : [];
  const seen = new Set(mine.map(stampKey));
  return [...mine, ...(Array.isArray(disk.approvedFixes) ? disk.approvedFixes : []).filter((e) => !seen.has(stampKey(e)))];
}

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
  const merged = mergedStamps(incoming, disk);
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

// The other direction (BRO-9080, from BRO-10464): an approved clear ("this IS the right production / show / a review").
// What a check writes next to each flag. They go back to the stored values with the flag, or the review stays hidden
// (rejectionReason) or reads as "was flagged" (the provenance trail).
const FLAG_COMPANIONS = {
  wrongShow: ['wrongShowReason', 'wrongShowNote', 'wrongShowAutoCleared', 'wrongShowAutoClearedAt', 'wrongShowSelfHealed', 'wrongShowSelfHealReason'],
  wrongProduction: [...WRONG_PRODUCTION_PROVENANCE_FIELDS, 'wrongProductionReason', 'wrongProductionNote',
    'wrongProductionAutoCleared', 'wrongProductionAutoClearedAt', 'wrongProductionSelfHealed', 'wrongProductionSelfHealReason'],
  isNonReview: ['isNonReviewReason', 'nonReviewSelfHealed', 'nonReviewSelfHealReason'],
  isRoundupArticle: ['roundupArticleReason', 'roundupNote'],
};
// Shared by every exclusion, so each goes back only when the value that arrived is one a re-flag writes, and no other
// exclusion arrives with it: a garbage-text rejection or a deliberate removal in the same write stands.
const FLAG_REJECTIONS = new Set(['wrong_show', 'wrong_production', 'not_a_review']);
const FLAG_TIER_REASON = /^(wrong (show|production)|not a review|non-?review|roundup)/i;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const SAME_PLAN_MS = 60 * 1000;

/** Was this clear given on the page the record is on now? A review moved since then is a new question. */
function clearIsAboutThisPage(stamp, record) {
  const at = String(stamp.at || '');
  for (const k of ['routedAt', 'reroutedAt', 'rehomedAt', 'movedAt']) {
    if (record[k] && String(record[k]) > at) return false;
  }
  if (stamp.judgedShowId && record.showId && stamp.judgedShowId !== record.showId) return false;
  const from = record._renamedFrom;
  if (from && typeof from.file === 'string' && record.showId && String(from.at || '') > at
    && from.file.split('/')[0] !== record.showId
    // One plan can clear the flag and then move the file (An Act of God): that clear is about the new page.
    && !(Date.parse(from.at) - Date.parse(at) < SAME_PLAN_MS)) return false;
  return true;
}

/** Was it given on the text the record holds now? An older clear has no binding, so a later fetch ends it. */
function clearIsAboutThisText(stamp, incoming, disk) {
  if (stamp.boundTo) return approvedFixStillBound(stamp, incoming);
  const before = approvedFixBinding(disk);
  const after = approvedFixBinding(incoming);
  if (before.url !== after.url || before.contentHash !== after.contentHash) return false;
  return !(incoming.textFetchedAt && String(incoming.textFetchedAt) > String(stamp.at || ''));
}

/** True when `field` is off and the newest approval cleared it, for the page and text this record has now. */
function approvedClearHolds(record, field) {
  if (record?.[field] === true) return false; // already undone: the drift audit reports it, readers keep the flag
  const stamp = newestStamp(record, field);
  return !!stamp && normalized(stamp.newValue) === null
    && clearIsAboutThisPage(stamp, record) && clearIsAboutThisText(stamp, record, record);
}

/**
 * BRO-9080: pinApprovedExclusions for the opposite verdict. A person cleared the flag on this text, on this page, and
 * a writer is setting it again: the write keeps everything else and drops the flag. No manual-clear marker is added:
 * a marker survives a later url or text change, and this clear must not.
 *
 * Passes a write whose flag a newer approved stamp sets (an approved plan), one a person marked as reviewed
 * (humanReviewedWrongProduction and the like), and a flag that was already on disk (the drift audit reports that one).
 * Mutates `incoming`. Returns [{ field, fixId, touched }] with the keys it changed.
 */
function pinApprovedClears(incoming, disk) {
  if (!incoming || typeof incoming !== 'object' || !disk || typeof disk !== 'object') return [];
  const merged = mergedStamps(incoming, disk);
  if (!merged.length) return [];
  const view = { ...incoming, approvedFixes: merged };
  const pinned = [];
  for (const field of PINNED_EXCLUSION_FIELDS) {
    if (incoming[field] !== true || disk[field] === true) continue;
    const stamp = newestStamp(view, field);
    if (!stamp || normalized(stamp.newValue) !== null) continue;
    if (!clearIsAboutThisPage(stamp, view) || !clearIsAboutThisText(stamp, view, disk)) continue;
    if (incoming[`humanReviewed${field[0].toUpperCase()}${field.slice(1)}`] === true) continue;
    pinned.push({ field, fixId: stamp.fixId || null, touched: [] });
  }
  if (!pinned.length) return pinned;
  const putBack = (k, touched) => {
    if (same(incoming[k], disk[k])) return;
    if (disk[k] === undefined) delete incoming[k]; else incoming[k] = disk[k];
    touched.push(k);
  };
  for (const p of pinned) {
    incoming[p.field] = false;
    p.touched.push(p.field);
    for (const k of FLAG_COMPANIONS[p.field]) putBack(k, p.touched);
  }
  if (!PINNED_EXCLUSION_FIELDS.some((f) => incoming[f] === true)) {
    const { touched } = pinned[0];
    putBack('contentVerificationPromoted', touched);
    if (/^retracted wrong(Show|Production)AutoCleared/.test(incoming.clearBreadcrumbRetracted || '')) {
      for (const k of ['clearBreadcrumbRetracted', 'clearBreadcrumbRetractedAt', 'clearBreadcrumbRetractedFields']) putBack(k, touched);
    }
    if (FLAG_REJECTIONS.has(incoming.rejectionReason) && incoming.rejectionReason !== disk.rejectionReason) {
      for (const k of ['rejectionReason', 'rejectedAt', 'rejectedBy']) putBack(k, touched);
    }
    const tierReason = incoming.contentTierReason;
    if (incoming.contentTier === 'invalid' && disk.contentTier && disk.contentTier !== 'invalid' && !incoming.rejectionReason
      && (!tierReason || tierReason === disk.contentTierReason || FLAG_TIER_REASON.test(tierReason))) {
      for (const k of ['contentTier', 'contentTierReason', 'tierReason', 'incompleteReason', 'incompleteDetail']) putBack(k, touched);
    }
  }
  if (merged.length !== (Array.isArray(incoming.approvedFixes) ? incoming.approvedFixes.length : 0)) incoming.approvedFixes = merged;
  return pinned;
}

/**
 * The whole pin step for a writer about to replace a review file: pinApprovedExclusions, plus the 'invalid' tier the
 * kept exclusion put on the disk copy. Both write paths call it: safeWriteReview, and persistReviewSnapshot, which
 * writes on its own and had no pin until BRO-9080. Approved clears are kept first (pinApprovedClears). Mutates
 * `incoming`, and `caller` (the object the writer passed, when the guard merged it into a copy) for a kept clear.
 * Returns the exclusion pins only; kept clears are logged.
 */
function keepApprovedExclusions(incoming, disk, { log = console.warn, name = '', caller = null } = {}) {
  const cleared = pinApprovedClears(incoming, disk);
  if (cleared.length) {
    log(`[review-write-guard] ${name}: kept approved clear ${cleared.map((c) => `${c.field}=false (fix ${c.fixId || '?'}; the writer set it again)`).join(', ')}`);
    // The guard may be working on a merged copy; the caller decides from its own object whether the review is out.
    if (caller && caller !== incoming) {
      for (const k of cleared.flatMap((c) => c.touched)) {
        if (incoming[k] === undefined) delete caller[k]; else caller[k] = incoming[k];
      }
    }
  }
  const pinned = pinApprovedExclusions(incoming, disk);
  if (!pinned.length) return pinned;
  if (disk.contentTier === 'invalid' && incoming.contentTier !== 'invalid') {
    incoming.contentTier = 'invalid';
    if (disk.contentTierReason) incoming.contentTierReason = disk.contentTierReason;
  }
  log(`[review-write-guard] ${name}: kept approved exclusion ${pinned.map((p) => `${p.field}=true (fix ${p.fixId || '?'}, writer sent ${JSON.stringify(p.was)})`).join(', ')}`);
  return pinned;
}

module.exports = { keepApprovedExclusions, canChangeApprovedField, canRecoverReview, canRepairCircularPair, holdsApprovedValue, latestBoundApproval, pinApprovedExclusions, pinApprovedClears, approvedClearHolds, PINNED_EXCLUSION_FIELDS };
