'use strict';
/**
 * gap-reopen-cause.js (BRO-8632): why a gap-recovery 'recovered' review was
 * reopened, and the two guards that stop the avoidable reopens.
 *
 * 2026-11-30 nightly: 41 reopened, 19 superseded, 22 "lost". Traced through the
 * review-texts git history:
 *   - 8 were never lost. The Wayback CI job had landed them on origin/main at
 *     04:24; the 06:30 reconcile read the Mac's local clone, which had not
 *     pulled yet, so it saw the pre-recovery excerpt (dropStaleCloneReopens).
 *   - 8 were overwritten by collect-review-texts.js (7 checkpoint runs + 1
 *     opening-night poller run, which runs the same collector): it re-fetched
 *     the same url, got the same short teaser the recovery had replaced
 *     (rosie-revere st-louis-mag 2601 -> 504, wicked standard 2295 -> 1167) and
 *     wrote it over the recovered article (recoveredTextDowngrade).
 *   - 6 one-offs: a deliberate joint-split re-trim (BRO-8292), a file removed
 *     by an approved fix, transient blanks since healed, later re-recoveries.
 * All functions here are pure.
 */

// Same bar the reconcile uses: a text within 90% of what the recovery wrote is intact.
const INTACT_RATIO = 0.9;
const RECOVERY_METHOD_RE = /^(gap-recovery|wayback-recovery)/;
// A free same-url recovery (raw-HTML extraction of the page the collector also
// reads) may be replaced by the collector's cleaner, shorter extraction down to
// the reconcile's supersede bar (gap-recovery-ledger SUPERSEDE_MIN_RATIO,
// BRO-7171); below it the new text is the teaser the recovery replaced. Paid,
// archive and subscriber-browser recoveries hold text the free page lacks.
const SAME_URL_FREE_RE = /^gap-recovery-(refetch-free|url-find|url-rediscover)$/;
const SAME_URL_FREE_MIN_RATIO = 0.4;
const SUPERSEDE_MIN_CHARS = 500;

function textLen(review) {
  return review && typeof review.fullText === 'string' ? review.fullText.trim().length : 0;
}

/** Was the stored text written by gap recovery (the driver or the Wayback job)? */
function isRecoveredText(review) {
  if (!review || textLen(review) === 0) return false;
  if (review.textRecoveryProvenance && typeof review.textRecoveryProvenance === 'object') return true;
  return RECOVERY_METHOD_RE.test(String(review.fetchMethod || '')) || RECOVERY_METHOD_RE.test(String(review.sourceMethod || ''));
}

/**
 * Should a collector write of `newText` be refused because it would replace a
 * recovered text with a materially shorter one? A refetch that is meant to
 * replace the stored body (forced wrong-page refetch, URL correction, stored
 * text judged the wrong article) is always allowed.
 * @param {object} existing review JSON on disk
 * @param {string} newText the fetched text about to be stored
 * @param {{forced?:boolean, urlCorrected?:boolean, differentUrl?:boolean}} [opts]
 * @returns {{skip:boolean, reason:string|null}}
 */
function recoveredTextDowngrade(existing, newText, opts = {}) {
  if (!isRecoveredText(existing)) return { skip: false, reason: null };
  if (opts.forced || opts.urlCorrected || opts.differentUrl) return { skip: false, reason: null };
  if (existing.needsRefetch === true) return { skip: false, reason: null };
  const cv = existing.contentVerification;
  if (cv && (cv.wrongArticle || cv.isValid === false)) return { skip: false, reason: null };
  const have = textLen(existing);
  const got = typeof newText === 'string' ? newText.trim().length : 0;
  const sameUrlFree = SAME_URL_FREE_RE.test(String(existing.sourceMethod || existing.fetchMethod || ''));
  if (got >= Math.floor(have * INTACT_RATIO)) return { skip: false, reason: null };
  // The reconcile only calls a free same-url replacement 'superseded' when it
  // is also substantive (gap-recovery-ledger isSubstantiveText: 500+ chars).
  if (sameUrlFree && got >= SUPERSEDE_MIN_CHARS && got >= Math.floor(have * SAME_URL_FREE_MIN_RATIO)) return { skip: false, reason: null };
  return {
    skip: true,
    reason: `recovered text (${existing.fetchMethod || existing.sourceMethod || 'gap-recovery'}, ${have}ch) would be replaced by a shorter fetch (${got}ch) (BRO-8632)`,
  };
}

/**
 * Was the stored text cut on purpose (a joint article split to this show's
 * section, a hand-isolated column, a trim of text that ran into the next
 * production)? Such a text is shorter than the recovery by design and must
 * not be restored over. Returns the marker name, or null.
 */
function deliberateTrimMarker(review) {
  if (!review) return null;
  for (const f of ['multiShowSplitParent', 'multiShowSplitChild', 'multiShowSplitTextLength', 'multiShowSectionIsolatedAt', 'multiShowTrim', 'multiShowHeldTrim', 'fullTextTrimmed', 'columnSectionIsolated']) {
    if (review[f] != null && review[f] !== false) return f;
  }
  const prov = review.textRecoveryProvenance;
  if (prov && typeof prov === 'object' && prov.columnSectionIsolated) return 'textRecoveryProvenance.columnSectionIsolated';
  return null;
}

/** Latest 'recovered' row per review key at or before each reopen. */
function latestRecoveredByKey(rows) {
  const out = new Map();
  for (const r of rows || []) {
    if (!r || r.outcome !== 'recovered' || !r.reviewKey) continue;
    const prev = out.get(r.reviewKey);
    if (!prev || String(r.ts) >= String(prev.ts)) out.set(r.reviewKey, r);
  }
  return out;
}

/**
 * Drop reopens whose recovered text IS on origin/main: the reconcile read a
 * local clone that had not pulled a landing made by another machine (CI's
 * Wayback job). `readOrigin(key)` returns the origin/main review or null
 * (unreadable origin keeps the reopen: unknown is not intact).
 * @returns {{kept:Array, dropped:Array}}
 */
function dropStaleCloneReopens(reopens, rows, readOrigin) {
  const rec = latestRecoveredByKey(rows);
  const kept = [];
  const dropped = [];
  for (const r of reopens || []) {
    const row = rec.get(r.reviewKey);
    const bytes = row && Number(row.bytesAfter);
    let origin = null;
    if (Number.isFinite(bytes) && bytes > 0) { try { origin = readOrigin(r.reviewKey, row); } catch { origin = null; } }
    if (origin && textLen(origin) >= Math.floor(bytes * INTACT_RATIO)) dropped.push({ ...r, cause: 'stale_clone' });
    else kept.push(r);
  }
  return { kept, dropped };
}

/**
 * Classify one reopen from the file's history after the recovery landed.
 * @param {object} p
 * @param {number} p.recoveredBytes bytesAfter of the recovered row
 * @param {object|null} p.originAtReopen the file on origin/main when the reopen was written (null: absent)
 * @param {Array<{subject:string, review:object|null}>} p.history commits touching the file
 *   after the recovery, oldest first, with the file's content at each
 * @returns {{cause:string, writer:string|null}}
 */
function classifyReopenCause({ recoveredBytes, originAtReopen, history = [] }) {
  const need = Math.floor(Number(recoveredBytes || 0) * INTACT_RATIO);
  if (originAtReopen && textLen(originAtReopen) >= need) return { cause: 'stale_clone', writer: null };
  let wasIntact = false;
  for (const h of history) {
    if (h.review && textLen(h.review) >= need) { wasIntact = true; continue; }
    const subject = String(h.subject || '');
    const writer = writerOf(subject);
    if (!h.review) return { cause: 'file_removed', writer };
    if (/BRO-8292|re-trim|joint split/i.test(subject)) return { cause: 'deliberate_trim', writer };
    if (textLen(h.review) === 0) return { cause: 'blanked', writer };
    if (writer === 'collect-review-texts' || writer === 'opening-night-poller') return { cause: 'collector_shorter_refetch', writer };
    return { cause: wasIntact ? 'overwritten_other' : 'overwritten_before_landing', writer };
  }
  if (!originAtReopen) return { cause: 'file_removed', writer: null };
  return { cause: 'unknown', writer: null };
}

function writerOf(subject) {
  if (/Checkpoint review texts|Collect Review Texts/i.test(subject)) return 'collect-review-texts';
  if (/Opening night poller/i.test(subject)) return 'opening-night-poller';
  if (/Gather Review/i.test(subject)) return 'gather-reviews';
  if (/scrape-westendtheatre/i.test(subject)) return 'scrape-westendtheatre';
  if (/enrich-reviews/i.test(subject)) return 'enrich-reviews';
  if (/Execute Approved Fix/i.test(subject)) return 'execute-approved-fix';
  return subject.slice(0, 60) || null;
}

module.exports = { INTACT_RATIO, SAME_URL_FREE_MIN_RATIO, deliberateTrimMarker, isRecoveredText, recoveredTextDowngrade, dropStaleCloneReopens, classifyReopenCause, writerOf, latestRecoveredByKey };
