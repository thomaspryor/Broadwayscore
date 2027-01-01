// BRO-9080 class guard: "Data: approved-fix drift" was filed 3 times (BRO-8302,
// BRO-8489, BRO-9073), each time because a DIFFERENT script cleared an approved
// exclusion flag (wrongShow/wrongProduction/isNonReview/isRoundupArticle/
// duplicateOf) and each fix patched only that script. This test closes the open
// end: any script that clears one of those flags must reference the approved-fix
// guard layer, or be listed in UNGUARDED_BASELINE (a ratchet that may only shrink).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIELDS = 'wrongShow|wrongProduction|isNonReview|isRoundupArticle|duplicateOf';
const CLEARS = new RegExp(
  `(delete [A-Za-z_.'"]*[.\\[]['"]?(${FIELDS})\\b|\\.(${FIELDS}) *= *(false|null|undefined|''))`);
const GUARD = /approved-fix|approvedFix|canChangeApprovedField|canRecoverReview|hasApprovedFlag|holdsApproved|assessClearSafety|clearHeldReason/;

// Writers that clear exclusion flags without referencing the approved-fix layer
// as of BRO-9080. Do NOT add to this list: import approved-fix-writer-guards
// (canChangeApprovedField / canRecoverReview) in the writer instead. Remove
// entries as writers are guarded or deleted.
export const UNGUARDED_BASELINE = new Set(`
scripts/audit-exclusion-flags.js
scripts/classify-non-reviews.js
scripts/heal-duplicate-of-direction.js
scripts/fix-unknown-critics.js
scripts/rebuild-all-reviews.js
scripts/audit-corpus-contamination.js
scripts/audit-same-job-breadcrumb-coverage.js
scripts/unflag-content-reviewed.js
scripts/backfill-timeout-london-mislabels.js
scripts/gather-reviews.js
scripts/audit-bro79-ensemble-rejections.js
scripts/fix-inverted-byline-duplicates.js
scripts/migrations/sweep-cv-promoted-fps-2026-05.js
scripts/lib/outlet-mismatch-heal.js
scripts/lib/manual-review-fields.js
scripts/lib/consent-refetch.js
scripts/lib/pending-sibling-productions.js
scripts/lib/review-normalization.js
scripts/lib/cascade-clear-duplicate-refs.js
scripts/lib/multi-show-isolation-plan.js
scripts/lib/duplicate-of-url-mismatch.js
scripts/lib/stale-flag-neutralization.js
scripts/lib/wrongproduction-provenance.js
scripts/lib/multi-show-review-fanout.js
scripts/one-off/sweep-revival-wrong-production.js
scripts/one-off/clear-mincemeat-wrongprod.js
scripts/video-reviews/verify-productions.js
scripts/one-off/recover-wp-cv-valid.js
`.trim().split('\n'));

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, out); }
    else if (/\.(js|mjs)$/.test(e.name) && !/test/i.test(e.name)) out.push(p);
  }
  return out;
}

const unguarded = walk(path.join(root, 'scripts'))
  .filter((f) => { const s = fs.readFileSync(f, 'utf8'); return CLEARS.test(s) && !GUARD.test(s); })
  .map((f) => path.relative(root, f));

test('BRO-9080: no new script clears an exclusion flag without the approved-fix guard layer', () => {
  const fresh = unguarded.filter((f) => !UNGUARDED_BASELINE.has(f));
  assert.deepEqual(fresh, [],
    `These scripts clear wrongShow/wrongProduction/isNonReview/isRoundupArticle/duplicateOf but never consult approved fixes. ` +
    `Import canChangeApprovedField/canRecoverReview from scripts/lib/approved-fix-writer-guards.js before clearing: ${fresh.join(', ')}`);
});

test('BRO-9080: baseline only shrinks (guarded or deleted writers must leave the list)', () => {
  const stale = [...UNGUARDED_BASELINE].filter((f) => !unguarded.includes(f));
  assert.deepEqual(stale, [], `Remove from UNGUARDED_BASELINE: ${stale.join(', ')}`);
});

// BRO-10464: the other direction. The tour integrity pass SET wrongProduction 37 minutes after an approved plan had
// cleared it, hiding a real review again; the checks above only watch scripts that clear a flag. Same ratchet: a
// script that sets one of these flags asks canChangeApprovedField(record, field, true) first.
const FLAGS = 'wrongShow|wrongProduction|isNonReview|isRoundupArticle';
const SETS = new RegExp(`(?<![\\w$'"])(?:[\\w$]+\\.)+(?:${FLAGS})\\s*=\\s*true\\b|(?<![\\w$])(?:${FLAGS}):\\s*true\\b`);
const SET_GUARD = /approved-fix|approvedFix|canChangeApprovedField|hasApprovedClear/;
const code = (f) => fs.readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

// Scripts that set a flag without that question as of 2027-01-01. Do NOT add to this list; it may only shrink.
export const UNGUARDED_SETTERS = new Set(`
scripts/adjudicate-review-queue.js
scripts/apply-cross-production-llm-flags.js
scripts/audit-corpus-contamination.js
scripts/audit-cross-attribution-by-critic.js
scripts/audit-cross-show-url-collisions.js
scripts/audit-cross-show-url.js
scripts/audit-cv-wrongproduction-lifetime.js
scripts/audit-exclusion-flags.js
scripts/audit-non-reviews.js
scripts/audit-orphaned-wrongprod-provenance.js
scripts/audit-pre2005-reviews.js
scripts/audit-review-type-wrong-show.js
scripts/audit-show-review-gap.js
scripts/audit-sibling-title-misroute.js
scripts/audit-touring-contamination.js
scripts/audit-wrong-production.js
scripts/auto-triage-cross-production.js
scripts/backfill-roundup-pull-quote-compilation.js
scripts/classify-non-reviews.js
scripts/classify-wrong-production.js
scripts/classify-wrong-show.js
scripts/cleanup-dedup-comprehensive.js
scripts/cleanup-known-issues.js
scripts/cleanup-review-sources.js
scripts/extract-bww-reviews.js
scripts/extract-dtli-reviews.js
scripts/fetch-guardian-reviews.js
scripts/fix-aggregator-gap-override-contamination.js
scripts/fix-bro-3482-wrong-url-reviews.js
scripts/fix-cross-outlet-attributions-fulltext.js
scripts/fix-cross-outlet-attributions.js
scripts/fix-timeout-we-attribution.js
scripts/fix-wrong-production-reviews.js
scripts/fix-wrong-reviews.js
scripts/flag-bww-reviews-page-roundups.js
scripts/flag-junk-url-reviews.js
scripts/flag-we-cross-production.js
scripts/flag-wet-roundup-misattributions.js
scripts/flag-wrong-production-by-date.js
scripts/flag-wrong-production-by-url-date.js
scripts/flag-wrong-production-pending.js
scripts/gather-reviews.js
scripts/heal-sibling-misroutes.js
scripts/lib/guardian-publication.js
scripts/lib/limbo-gate.js
scripts/lib/non-review-patterns.js
scripts/lib/orphan-production-clusters.js
scripts/lib/review-file-writer.js
scripts/rebuild-all-reviews.js
scripts/repair-noteless-wrongprod-autoclear.js
scripts/resolve-date-guard-holds.js
scripts/resolve-remaining-collisions.js
scripts/shadow-autoclear-report.js
scripts/sweep-false-positive-wrong-production.js
scripts/sweep-named-non-review-urls.js
scripts/sweep-wrongproduction-corroboration.js
scripts/video-reviews/verify-productions.js
`.trim().split('\n'));

const unguardedSetters = walk(path.join(root, 'scripts'))
  .filter((f) => { const s = code(f); return SETS.test(s) && !SET_GUARD.test(s); })
  .map((f) => path.relative(root, f));

test('BRO-10464: no new script sets an exclusion flag without asking what an approved fix decided', () => {
  const fresh = unguardedSetters.filter((f) => !UNGUARDED_SETTERS.has(f));
  assert.deepEqual(fresh, [],
    `These scripts set wrongShow/wrongProduction/isNonReview/isRoundupArticle to true but never ask whether an approved fix cleared it. ` +
    `Call canChangeApprovedField(record, field, true) from scripts/lib/approved-fix-writer-guards.js first: ${fresh.join(', ')}`);
  // The pass that caused this must be seen by the pattern at all, and now be guarded.
  const tour = code(path.join(root, 'scripts/lib/tour-backfill.js'));
  assert.ok(SETS.test(tour) && SET_GUARD.test(tour));
});

test('BRO-10464: the setter baseline only shrinks', () => {
  const stale = [...UNGUARDED_SETTERS].filter((f) => !unguardedSetters.includes(f));
  assert.deepEqual(stale, [], `Remove from UNGUARDED_SETTERS: ${stale.join(', ')}`);
});
