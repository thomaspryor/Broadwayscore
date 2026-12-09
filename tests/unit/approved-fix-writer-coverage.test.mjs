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
const GUARD = /approved-fix|approvedFix|canChangeApprovedField|canRecoverReview|hasApprovedFlag|holdsApproved|assessClearSafety/;

// Writers that clear exclusion flags without referencing the approved-fix layer
// as of BRO-9080. Do NOT add to this list: import approved-fix-writer-guards
// (canChangeApprovedField / canRecoverReview) in the writer instead. Remove
// entries as writers are guarded or deleted.
export const UNGUARDED_BASELINE = new Set(`
scripts/audit-exclusion-flags.js
scripts/classify-non-reviews.js
scripts/fix-non-review-misclassifications.js
scripts/heal-duplicate-of-direction.js
scripts/fix-unknown-critics.js
scripts/clear-stale-roundup-flags.js
scripts/rebuild-all-reviews.js
scripts/audit-corpus-contamination.js
scripts/audit-review-url-clusters.js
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
scripts/lib/wrong-production-clear.js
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
