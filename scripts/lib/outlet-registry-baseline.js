/**
 * Baseline-diff logic for audit-outlet-registry.js (task #1666).
 *
 * Mirrors scripts/lib/broadway-category-predicate-baseline.js (task #1665) but
 * uses a plain Set, not a multiset/occurrence-count Map. The predicate script
 * needed a multiset because the SAME (file, snippet) text can legitimately
 * appear on multiple distinct lines within one file (e.g. 12 near-identical
 * hits in newsletter/generate.mjs) — a Set would let one baselined occurrence
 * excuse an unbounded number of current ones with that same text.
 *
 * That hazard doesn't apply here: audit-outlet-registry.js's
 * auditOutletRegistry() already dedupes findings.missingFromRegistry by
 * outletId via a `Map` (see `missingOutlets` in audit-outlet-registry.js)
 * before it's ever returned from a single scan — an outletId can appear at
 * most once per run. There is no per-key duplicate-collapse hazard for a
 * plain Set to hide behind.
 *
 * Pure functions only — no fs — so both the CLI and the test require() the
 * same logic (CLAUDE.md rule 15).
 */
'use strict';

// baselineOutletIds: array of outletId strings as stored in the baseline
// JSON's `outletIds` array. Returns a Set for O(1) membership checks.
function baselineKeySet(baselineOutletIds) {
  return new Set(baselineOutletIds || []);
}

// missingOutlets: array of { outletId, ... } as produced by
// audit-outlet-registry.js's auditOutletRegistry() (findings.missingFromRegistry).
// baselineSet: Set from baselineKeySet(). Returns the subset of missingOutlets
// whose outletId is NOT in the baseline — i.e. newly-introduced gaps.
function computeNewViolators(missingOutlets, baselineSet) {
  return (missingOutlets || []).filter(m => !baselineSet.has(m.outletId));
}

// What fails `audit-outlet-registry.js --strict` (test.yml, every push).
//
// BRO-8881: a new outlet missing from the registry is NOT on this list. It comes
// from the bot-written review corpus, never from the push under test, and
// outlet-registry-baseline-maintenance.yml absorbs it daily (and fails itself when
// more than 5 appear at once). Failing pushes on it went red until that job ran:
// 25 alerts Nov 10 - Dec 29. Two rounds of "defer it while the file is young"
// (BRO-4401, then a 30h grace) both leaked, because the file's firstSeenAt says
// nothing about when its outlet came into scope: writers left it unstamped, and
// weeks-old files enter the scan the day they are scored or un-flagged.
//
// missingOutlets is accepted so the rule is visible, and returned as `advisory`.
function strictOutcome({ badCvStyles = [], armedCvStyles, badRegistryFields = [], newJunkViolators = [], missingOutlets = [] } = {}) {
  const failures = [];
  if (badCvStyles.length > 0) failures.push('invalid-cv-style');
  if (!(armedCvStyles > 0)) failures.push('cv-style-disarmed');
  if (badRegistryFields.length > 0) failures.push('invalid-registry-field');
  if (newJunkViolators.length > 0) failures.push('junk-registry-entry');
  return { failures, advisory: missingOutlets.map((m) => m.outletId) };
}

module.exports = { baselineKeySet, computeNewViolators, strictOutcome };
