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
 * BRO-10503: may a model vote write these edits? A vote signs its edit as a new approval, so the write guard's pin sees
 * nothing to keep and the vote would silently overturn a fix made by hand for this same text. By Jan 1 2027
 * that had happened to 7 reviews, 5 of them wrongly. A hand-made fix (no `by`) for this url and body stands until either changes;
 * a vote may still revise an earlier vote.
 */
function voteMayEdit(record, edits) {
  return Object.entries(edits || {}).every(([field, value]) => {
    // The wording and the clear marker follow the verdict. Neither is bound to a text, so they would outlive it.
    if (/(?:Reason|ManualClear)$/.test(field) && field !== 'rejectionReason') return true;
    const latest = latestBoundApproval(record, field);
    return !latest || !!latest.by || normalized(latest.newValue) === normalized(value);
  });
}

/** May a vote set this flag? */
const voteMayFlag = (record, field) => voteMayEdit(record, { [field]: true });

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
const FLAG_REJECTION = { wrongShow: 'wrong_show', wrongProduction: 'wrong_production', isNonReview: 'not_a_review' };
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

const CONTENT_CHANGED_AT = ['textFetchedAt', 'urlUpdatedAt', 'urlDiscoveredAt'];

const sameContent = (a, b) => {
  const x = approvedFixBinding(a);
  const y = approvedFixBinding(b);
  return x.url === y.url && x.contentHash === y.contentHash;
};

/**
 * Was it given on the text the record holds now? A clear from before BRO-10464 has no binding: it holds until the
 * record shows its url or text changed after it. bindClearsBeforeChange() keeps that true for changes from now on.
 */
function clearIsAboutThisText(stamp, incoming, disk) {
  if (stamp.boundTo) return approvedFixStillBound(stamp, incoming);
  const at = String(stamp.at || '');
  if (CONTENT_CHANGED_AT.some((k) => incoming[k] && String(incoming[k]) > at)) return false;
  // `at` of a url change can be a bare day: the day of the clear itself counts as later.
  const moved = incoming._urlChangedClear;
  if (moved && moved.at && String(moved.at) >= at.slice(0, String(moved.at).length)) return false;
  return sameContent(disk, incoming);
}

/** A write that changes the url or text: note on each unbound clear which page and text it was about. */
function bindClearsBeforeChange(incoming, disk) {
  if (!Array.isArray(incoming?.approvedFixes) || !disk || sameContent(disk, incoming)) return;
  const unbound = (e) => e && !e.boundTo && PINNED_EXCLUSION_FIELDS.includes(e.field) && normalized(e.newValue) === null
    && Object.hasOwn(e, 'newValue') && (disk.approvedFixes || []).some((d) => stampKey(d) === stampKey(e));
  if (!incoming.approvedFixes.some(unbound)) return;
  const boundTo = approvedFixBinding(disk);
  incoming.approvedFixes = incoming.approvedFixes.map((e) => (unbound(e) ? { ...e, boundTo } : e));
}

/** A move to another show: note on each clear which show it was about, for when a later rename hides the move. */
function bindClearsToShow(record, showId, movedAt = new Date().toISOString()) {
  if (!Array.isArray(record?.approvedFixes)) return record;
  return { ...record, approvedFixes: record.approvedFixes.map((e) => (e && !e.judgedShowId
    && PINNED_EXCLUSION_FIELDS.includes(e.field) && Object.hasOwn(e, 'newValue') && normalized(e.newValue) === null
    && !(Date.parse(movedAt) - Date.parse(e.at) < SAME_PLAN_MS) ? { ...e, judgedShowId: showId } : e)) };
}

/** Did a person set this flag in this very write (the marks review-guards.js reads), without an approved stamp? */
function personSetsFlag(incoming, disk, field) {
  const arrives = (k) => present(incoming[k]) && !same(incoming[k], disk[k]);
  if (arrives(`humanReviewed${field[0].toUpperCase()}${field.slice(1)}`) || arrives('manualReviewedBy')) return true;
  if (REASON_FIELDS[field].some((k) => arrives(k) && /^(manual|human)\b/i.test(String(incoming[k])))) return true;
  if (arrives('rejectedBy') && require('./stale-automated-text-verdict').isHumanRejecter(incoming.rejectedBy)) return true;
  if (field === 'wrongProduction') return arrives('wrongProductionProvenance') && incoming.wrongProductionProvenance === 'manual';
  return field === 'isNonReview' && (['manualNonReviewSet', 'manualNonReviewBy', 'isNonReviewManual', 'isNotReview'].some(arrives)
    || (arrives('nonReviewMethod') && /^(manual|human)/i.test(String(incoming.nonReviewMethod))));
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
 * Passes a write whose flag a newer approved stamp sets (an approved plan), one a person sets in this write
 * (personSetsFlag), and a flag that was already on disk (the drift audit reports that one).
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
    if (personSetsFlag(incoming, disk, field)) continue;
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
    if (pinned.some((p) => FLAG_REJECTION[p.field] === incoming.rejectionReason) && incoming.rejectionReason && incoming.rejectionReason !== disk.rejectionReason) {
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
  bindClearsBeforeChange(incoming, disk); // after the pin, which writes back stamps the writer dropped
  if (!pinned.length) return pinned;
  if (disk.contentTier === 'invalid' && incoming.contentTier !== 'invalid') {
    incoming.contentTier = 'invalid';
    if (disk.contentTierReason) incoming.contentTierReason = disk.contentTierReason;
  }
  log(`[review-write-guard] ${name}: kept approved exclusion ${pinned.map((p) => `${p.field}=true (fix ${p.fixId || '?'}, writer sent ${JSON.stringify(p.was)})`).join(', ')}`);
  return pinned;
}

module.exports = { newestStamp, keepApprovedExclusions, canChangeApprovedField, voteMayEdit, voteMayFlag, canRecoverReview, canRepairCircularPair, holdsApprovedValue, latestBoundApproval, pinApprovedExclusions, pinApprovedClears, approvedClearHolds, bindClearsToShow, PINNED_EXCLUSION_FIELDS };
