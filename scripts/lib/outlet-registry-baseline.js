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

// BRO-8881: a few new outlets missing from the registry never fail anything.
// They come from the bot-written review corpus, not from the push under test, and
// outlet-registry-baseline-maintenance.yml absorbs them daily. Failing pushes on
// them went red until that job ran: 25 alerts Nov 10 - Dec 29. Two rounds of "defer
// it while the file is young" (BRO-4401, then a 30h grace) both leaked, because the
// file's firstSeenAt says nothing about when its outlet came into scope: writers left
// it unstamped, and weeks-old files enter the scan the day they are scored or un-flagged.
//
// Two shapes are NOT drift. --strict fails on them and the daily job refuses to absorb
// them, through this one function, so neither can hide what the other reports:
//   - a burst: more than 5 at once that nothing shows to be real, an id bug. A bug gives a second id to a site the
//     registry already knows, or several ids to one site; an outlet with a site of its own is a real one and is not
//     counted. Counting them all went red again on Dec 30, the day after this rule landed: regional shows brought in 11
//     at once, 9 with their own site, and the daily job refused them too, so the failure would have stayed (BRO-8881);
//   - an established outlet (10+ reviews; 97% of files are at one): new outlets arrive
//     with 1-3 reviews, so this one was dropped from the registry or lost an alias.
const NEW_OUTLET_BURST = 5;
const ESTABLISHED_OUTLET_REVIEWS = 10;

// Marks each missing outlet whose reviews all sit on a site no registered outlet has and no other missing one uses
// (ownSite). rows: { outletId, urls }. Returns the same rows. A row with no readable link stays unmarked.
function markOwnSites(rows, registry) {
  const { extractHost, getOutletDomains, hostMatchesDomain } = require('./outlet-domain-validation');
  const known = Object.values((registry && registry.outlets) || {}).flatMap(getOutletDomains);
  const hosts = new Map((rows || []).map((m) => [m, new Set((m.urls || []).map(extractHost).filter(Boolean))]));
  const users = new Map();
  for (const set of hosts.values()) for (const h of set) users.set(h, (users.get(h) || 0) + 1);
  for (const [m, set] of hosts) m.ownSite = set.size > 0 && [...set].every((h) => users.get(h) === 1 && !known.some((d) => hostMatchesDomain(h, d)));
  return rows;
}

// newOutlets: { outletId, count, ownSite } rows not in the baseline and not staged.
function notDriftReasons(newOutlets) {
  const rows = newOutlets || [];
  const reasons = [];
  if (rows.filter((m) => !m.ownSite).length > NEW_OUTLET_BURST) reasons.push('burst-of-new-outlets');
  if (rows.some((m) => m.count >= ESTABLISHED_OUTLET_REVIEWS)) reasons.push('established-outlet-missing');
  return reasons;
}

// Every reason `audit-outlet-registry.js --strict` (test.yml, every push) exits 1.
function strictFailures({ badCvStyles = [], armedCvStyles, badRegistryFields = [], newJunkViolators = [], newOutlets = [] } = {}) {
  const failures = notDriftReasons(newOutlets);
  if (badCvStyles.length > 0) failures.push('invalid-cv-style');
  if (!(armedCvStyles > 0)) failures.push('cv-style-disarmed');
  if (badRegistryFields.length > 0) failures.push('invalid-registry-field');
  if (newJunkViolators.length > 0) failures.push('junk-registry-entry');
  return failures;
}

module.exports = { baselineKeySet, computeNewViolators, markOwnSites, notDriftReasons, strictFailures };
