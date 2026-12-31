/**
 * Predicate for BRO-2740: a review file that carries wrongProduction
 * provenance (the detector ran and stamped its trail) while the
 * `wrongProduction` flag itself is gone, with no recorded human/automated
 * clear. Such a file reads as a clean, scoreable review.
 *
 * Complements scripts/lint-wrongproduction-provenance.js, which only checks
 * the write side (source code), never corpus files whose flag was dropped
 * after the write.
 *
 * An explicit `wrongProduction: false` is a recorded decision (clear paths
 * keep provenance on purpose) and is NOT an orphan; only a missing/null flag is.
 */

const fs = require('fs');
const path = require('path');
const { listShowDirs } = require('./list-show-dirs');

const PROVENANCE_FIELDS = [
  'wrongProductionDetectedBy',
  'wrongProductionProvenance',
  'wrongProductionDetail',
  '_wrongProductionDetectedBy',
  'wrongProductionLegacyAudit',
];

function hasProvenance(d) {
  return PROVENANCE_FIELDS.some(k => d[k] !== undefined && d[k] !== null && d[k] !== '');
}

// Every recorded-clear breadcrumb the pipeline writes (review-guards.js
// shouldSkipWrongProductionAudit, rebuild-all-reviews.js auto-clears).
function hasRecordedClear(d) {
  const v = d.wrongProductionManualClear;
  return (
    v === true || (typeof v === 'string' && v.length > 0) ||
    d.wrongProductionOverride === true ||
    d.humanReviewedWrongProduction === false ||
    !!d.wrongProductionAutoCleared ||
    !!d.wrongProductionAuditCleared
  );
}

// Already excluded from scoring by other flags, so a dropped wrongProduction
// flag exposes nothing (not "silent scoring exposure").
function isAlreadyExcluded(d) {
  return !!d.duplicateOf || d.isRoundupArticle === true || d.wrongShow === true;
}

/**
 * @param {object} d parsed review-text file
 * @param {{ includeExcluded?: boolean }} [opts] includeExcluded: also report a file another flag keeps off
 *   the site. It is not exposed yet, but it is the day that other flag clears (BRO-7575: the Cats, Jesus Christ
 *   Superstar and Whoopi cards were trails orphaned months earlier, hidden by duplicateOf / wrongShow).
 */
function isOrphanedWrongProdProvenance(d, { includeExcluded = false } = {}) {
  if (!d || typeof d !== 'object') return false;
  if (!hasProvenance(d)) return false;
  if (d.wrongProduction === true || d.wrongProduction === false) return false;
  if (hasRecordedClear(d)) return false;
  if (!includeExcluded && isAlreadyExcluded(d)) return false;
  return true;
}

/** Every orphan under a review-texts dir, files another flag hides included (the audit CLI's scan). */
function scanForOrphanedProvenance(dir) {
  const orphans = [];
  let scanned = 0;
  let unparseable = 0;
  for (const showId of listShowDirs(dir, { silent: true })) {
    let files;
    try { files = fs.readdirSync(path.join(dir, showId)).filter(f => f.endsWith('.json')); } catch { continue; }
    for (const f of files) {
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(dir, showId, f), 'utf8')); } catch { unparseable++; continue; }
      scanned++;
      if (isOrphanedWrongProdProvenance(d, { includeExcluded: true })) orphans.push(`${showId}/${f}`);
    }
  }
  return { orphans: orphans.sort(), scanned, unparseable };
}

module.exports = { PROVENANCE_FIELDS, isOrphanedWrongProdProvenance, scanForOrphanedProvenance };
