#!/usr/bin/env node
/**
 * apply-audit-flags.js — Reads audit reports and applies flags to review-text source files.
 *
 * Closes the detection→action loop:
 *   detect-syndicated-duplicates.js → data/audit/syndicated-duplicates.json
 *   this script reads that JSON → applies fullTextWrongAuthor / isSyndicatedDuplicate flags
 *
 * Usage:
 *   node scripts/apply-audit-flags.js                    # apply high-confidence findings
 *   node scripts/apply-audit-flags.js --dry-run           # preview what would change
 *   node scripts/apply-audit-flags.js --confidence=all    # apply all confidence levels
 *   node scripts/apply-audit-flags.js --files=<show>/<file>.json,... --expect=N [--apply]
 *       BRO-10429: only these records, which hold a colleague's article and whose own page can't be read again. Each
 *       one is checked against the show's other reviews first; all N must pass or nothing is written. Dry run without --apply.
 */

const fs = require('fs');
const { hasExcerpt: hasAnyExcerpt } = require('./lib/excerpt-fields');
const path = require('path');
const { safeWriteReview } = require('./lib/review-write-guard');

const { hasHelpFlag } = require('./lib/cli-help.js');
const { markRescoreFlagged } = require('./lib/rescore-lifecycle');
const { markRescoreNeeded } = require('./lib/rescore-flagging');
const { findTextOwner } = require('./lib/wrong-author-text');
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const { hasApprovedClear } = require('./lib/approved-fix-flag');

const USAGE = `apply-audit-flags.js — Reads audit reports and applies flags to review-text source files.

Usage:
  node scripts/apply-audit-flags.js [options]
  node scripts/apply-audit-flags.js --help, -h    print this usage and exit
`;

// --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); process.exit(0); }
const AUDIT_PATH = path.join(__dirname, '..', 'data', 'audit', 'syndicated-duplicates.json');
const REVIEW_TEXTS_BASE = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');

// Known false positives from manual review — byline detector picks up non-critic names
const FALSE_POSITIVES = new Set([
  'frozen-2018/insidethemagic--cristina-sanza.json',     // "Theater Cristina" is not a byline
  'the-great-gatsby-2024/theater-scene--deirdre-donovan.json', // "Marc Bruni" is the director, not a critic
]);

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const confidenceFilter = (args.find(a => a.startsWith('--confidence=')) || '--confidence=high').split('=')[1];

/** Drop another writer's text and every score read from it; the record keeps its own excerpts. */
function setAsideWrongAuthorText(filePath, data, mismatch) {
  const hasExcerpt = hasAnyExcerpt(data);
  data.fullTextWrongAuthor = true;
  // Freshness stamp for review-write-guard.js's CLEAR_BREADCRUMBS (task
  // #1237) — without it, the SAME job's later push-review-texts restore
  // step sees committed HEAD (checked out before this ran) still carrying
  // the wrong-author fullText/assignedScore/ensembleData and resurrects
  // them, silently undoing the contamination removal below.
  data.fullTextWrongAuthorAt = new Date().toISOString();
  data._authorMismatch = mismatch;
  delete data.fullText;
  // Clear scores computed from wrong fullText
  delete data.assignedScore;
  delete data.ensembleData;
  delete data.llmScore; // the rebuild falls back to this one (BRO-10429)
  delete data.llmMetadata;
  delete data.scoreSource;
  delete data.scoringModel;
  delete data.scoringTimestamp;
  // The "wrong article" verdict judged that text; kept, it would keep the scorer off the excerpt (BRO-10429).
  const verdict = data.contentVerification || {};
  for (const k of ['wrongArticle', 'verifiedAt', 'verifiedBy', 'reasoning']) delete verdict[k];
  delete data.llmPullQuote; // the other writer's line
  // `true`, never a label: the scorer's queue takes only needsRescore === true (BRO-10429, 21 records waited for good).
  markRescoreNeeded(data, 'fullTextWrongAuthor-applied', undefined, { requeue: true });
  data.contentTier = hasExcerpt ? 'excerpt' : 'stub';
  safeWriteReview(filePath, data, { force: true });
}

/** --files mode: set aside a colleague's article on named records. Returns the exit code. */
function applyNamedFiles(names, { expect, apply }) {
  const list = [...new Set(names)];
  const plan = [];
  for (const rel of list) {
    const [, showId, file] = rel.match(/^([a-z0-9][\w-]*)\/([^/\\]+\.json)$/i) || [];
    if (!file) { console.log(`  ✗ ${rel}: not <show>/<file>.json`); continue; }
    const dir = path.join(REVIEW_TEXTS_BASE, showId);
    const read = (f) => ({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) });
    if (!fs.existsSync(path.join(dir, file))) { console.log(`  ✗ ${rel}: no such record`); continue; }
    const target = read(file);
    const owner = hasApprovedClear(target.data, 'fullTextWrongAuthor') ? { ok: false, reason: 'a person cleared this flag' }
      : findTextOwner(target, fs.readdirSync(dir).filter((f) => isReviewTextFile(f) && f !== file).map(read));
    console.log(owner.ok ? `  ${apply ? '✓' : '·'} ${rel}: ${Math.round(owner.shared * 100)}% of its text is in ${owner.file}` : `  ✗ ${rel}: ${owner.reason}`);
    if (owner.ok) plan.push({ rel, filePath: path.join(dir, file), data: target.data, owner });
  }
  // The same text proves a mix-up, not who wrote it: the caller names the borrower. Naming both would wipe the owner too.
  const both = plan.find((p) => plan.some((o) => o.rel === `${p.rel.split('/')[0]}/${p.owner.file}`));
  if (both) { console.log(`✗ ${both.rel} and ${both.owner.file} are both listed; name only the one holding the other's article`); return 1; }
  if (plan.length !== list.length || plan.length !== expect) { console.log(`✗ ${plan.length} of ${list.length} record(s) passed, --expect=${expect}; nothing written`); return 1; }
  let failed = 0;
  for (const { rel, filePath, data, owner } of apply ? plan : []) {
    setAsideWrongAuthorText(filePath, data, `Byline says ${owner.critic}, file says ${data.criticName}`);
    const after = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (after.fullText || after.fullTextWrongAuthor !== true) { failed++; console.log(`  ✗ ${rel}: write did not stick`); }
  }
  console.log(apply ? `applied: ${plan.length - failed} record(s), ${failed} failed` : `dry run: ${plan.length} record(s)`);
  return failed ? 1 : 0;
}

const filesArg = args.find((a) => a.startsWith('--files='));
// A mistyped --files must not fall through to the audit-report mode, which writes without --apply.
const unknown = args.filter((a) => !/^--(dry-run|confidence=.*|files=.+|expect=\d+|apply)$/.test(a));
if (unknown.length || (!filesArg && args.some((a) => /^--(apply|expect)/.test(a)))) {
  console.error(`✗ unexpected arguments: ${(unknown.length ? unknown : args).join(' ')}\n${USAGE}`);
  process.exit(1);
}
if (filesArg) {
  const expect = Number((args.find((a) => a.startsWith('--expect=')) || '').split('=')[1]);
  process.exit(applyNamedFiles(filesArg.slice(8).split(',').filter(Boolean), { expect, apply: args.includes('--apply') }));
}

if (!fs.existsSync(AUDIT_PATH)) {
  console.log('No audit report found at', AUDIT_PATH);
  console.log('Run: node scripts/detect-syndicated-duplicates.js');
  process.exit(0);
}

const audit = JSON.parse(fs.readFileSync(AUDIT_PATH, 'utf8'));
let applied = 0;
let skipped = 0;
let alreadyFlagged = 0;

// --- Apply author mismatches as fullTextWrongAuthor ---
if (audit.authorMismatches && audit.authorMismatches.length > 0) {
  console.log(`\n=== Author Mismatches (${audit.authorMismatches.length} found) ===\n`);

  for (const m of audit.authorMismatches) {
    const filePath = path.join(REVIEW_TEXTS_BASE, m.showId, m.file);

    const fileKey = `${m.showId}/${m.file}`;
    if (FALSE_POSITIVES.has(fileKey)) {
      console.log(`  SKIP (known false positive): ${fileKey}`);
      skipped++;
      continue;
    }

    if (!fs.existsSync(filePath)) {
      console.log(`  SKIP (file missing): ${m.showId}/${m.file}`);
      skipped++;
      continue;
    }

    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

    // Already flagged — don't double-flag
    if (data.fullTextWrongAuthor || data.wrongAttribution || data.duplicateOf) {
      alreadyFlagged++;
      continue;
    }

    // A human-approved plan cleared this flag on this content: never re-flag (BRO-6716).
    if (hasApprovedClear(data, 'fullTextWrongAuthor')) {
      console.log(`  SKIP (human cleared fullTextWrongAuthor): ${fileKey}`);
      skipped++;
      continue;
    }

    // Check if file still has fullText (may have been cleared already)
    if (!data.fullText) {
      alreadyFlagged++;
      continue;
    }

    const hasExcerpt = hasAnyExcerpt(data);
    const action = hasExcerpt ? 'fullTextWrongAuthor (has excerpts)' : 'fullTextWrongAuthor (stub)';

    console.log(`  ${dryRun ? 'WOULD APPLY' : 'APPLYING'}: ${m.showId}/${m.file}`);
    console.log(`    Detected: "${m.detectedAuthor}" in ${m.pattern}, expected: "${m.fileCritic}"`);
    console.log(`    Action: ${action}`);

    if (!dryRun) {
      setAsideWrongAuthorText(filePath, data, `Byline says ${m.detectedAuthor}, file says ${m.fileCritic}`);
    }
    applied++;
  }
}

// --- Apply syndication pairs as isSyndicatedDuplicate ---
if (audit.flagged && audit.flagged.length > 0) {
  console.log(`\n=== Syndication Pairs (${audit.flagged.length} flagged) ===\n`);

  for (const pair of audit.flagged) {
    const filePath = path.join(REVIEW_TEXTS_BASE, pair.showId, pair.secondaryFile);

    if (!fs.existsSync(filePath)) {
      console.log(`  SKIP (file missing): ${pair.showId}/${pair.secondaryFile}`);
      skipped++;
      continue;
    }

    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

    if (data.isSyndicatedDuplicate || data.duplicateOf) {
      alreadyFlagged++;
      continue;
    }

    console.log(`  ${dryRun ? 'WOULD APPLY' : 'APPLYING'}: ${pair.showId}/${pair.secondaryFile}`);
    console.log(`    Duplicate of: ${pair.primaryFile} (similarity: ${pair.similarity})`);

    if (!dryRun) {
      data.isSyndicatedDuplicate = true;
      data.duplicateOf = pair.primaryFile;
      data._syndicationNote = `Syndicated from ${pair.primaryOutlet} (detected by audit)`;

      safeWriteReview(filePath, data);
    }
    applied++;
  }
}

// --- Apply AP content detections ---
if (audit.apContentDetections && audit.apContentDetections.length > 0) {
  console.log(`\n=== AP Content Detections (${audit.apContentDetections.length} found) ===\n`);

  for (const det of audit.apContentDetections) {
    const filePath = path.join(REVIEW_TEXTS_BASE, det.showId, det.file);

    if (!fs.existsSync(filePath)) {
      skipped++;
      continue;
    }

    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

    if (data.isSyndicatedDuplicate || data.duplicateOf || data.fullTextWrongAuthor) {
      alreadyFlagged++;
      continue;
    }

    console.log(`  ${dryRun ? 'WOULD APPLY' : 'APPLYING'}: ${det.showId}/${det.file}`);
    console.log(`    AP signal: ${det.signal}`);

    if (!dryRun) {
      data.fullTextWrongAuthor = true;
      data._authorMismatch = `AP wire content detected in non-AP file: ${det.signal}`;
      // A label, not true, on purpose: the AP text is still in fullText and the scorer would read it.
      data.needsRescore = 'ap-content-detected';
      markRescoreFlagged(data);

      safeWriteReview(filePath, data);
    }
    applied++;
  }
}

console.log(`\n=== Summary ===`);
console.log(`Applied: ${applied}${dryRun ? ' (dry run)' : ''}`);
console.log(`Already flagged: ${alreadyFlagged}`);
console.log(`Skipped (missing): ${skipped}`);

if (dryRun && applied > 0) {
  console.log(`\nRe-run without --dry-run to apply changes.`);
}
