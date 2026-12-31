'use strict';

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

// Omitted scope preserves the standalone CLI's whole-corpus mode.
// An explicitly empty scope must never expand to the whole corpus.
function scopeCrossProductionIssues(issues, touchedFiles) {
  if (touchedFiles == null) return issues;
  const scope = new Set(touchedFiles);
  return issues.filter(issue => scope.has(issue.file));
}

/**
 * PURE (BRO-7355). What to do when the contamination gate fails after a batch. The gate reads every review we hold, so one
 * leak anywhere used to throw away the whole day's dates: Dec 30 2026, 35 reviews lost to three the batch never touched;
 * Nov 3 to 10, every day, to one review the batch kept re-dating wrongly. -> { mine, others } or null to fail the batch.
 */
function splitGateLeaks(report, touchedFiles) {
  if (!report || !Array.isArray(report.leaks) || !report.leaks.length) return null; // no reason we can act on
  if (!(Number(report.strictHits) <= Number(report.floor))) return null; // a mass spike, not single reviews
  const touched = new Set(touchedFiles);
  return { mine: report.leaks.filter((f) => touched.has(f)), others: report.leaks.filter((f) => !touched.has(f)) };
}

const DATE_FIELD_RE = /^(date[A-Z]|publishDate)/;

/** PURE. The review as it is now with only its date fields as last committed: a flag or text this run added stays. */
function withCommittedDate(current, committed, at) {
  const out = Object.fromEntries(Object.entries(current).filter(([k]) => !DATE_FIELD_RE.test(k)));
  for (const [k, v] of Object.entries(committed)) if (DATE_FIELD_RE.test(k)) out[k] = v;
  return { ...out, dateRecheckAttempted: at, dateBackfillFreeAttempted: at };
}

/** Puts one review's date back and marks it tried, so the next sweep moves on. Throws when it cannot. */
function undoDate(repoRoot, file, run) {
  const repo = path.join(repoRoot, 'data', 'review-texts');
  const old = run('git', ['-C', repo, 'show', `HEAD:./${file}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (old.error || old.status !== 0) throw new Error(`publishDate backfill safety check failed: cannot restore ${file}`);
  const fp = path.join(repo, file);
  const next = withCommittedDate(JSON.parse(fs.readFileSync(fp, 'utf8')), JSON.parse(old.stdout), new Date().toISOString());
  const wrote = require('./review-write-guard').safeWriteReview(fp, next, { merge: false });
  const saved = JSON.parse(fs.readFileSync(fp, 'utf8'));
  if ((wrote && wrote.wrote === false) || (saved.publishDate || null) !== (next.publishDate || null)) throw new Error(`publishDate backfill safety check failed: could not put back the date of ${file}`);
}

/** Refresh date-dependent evidence, apply scoped flags, then check for
 * contamination: a leak this batch made is undone, one it did not make is reported, anything else fails the batch. Call after date writes and before reporting batch completion.
 * The audit remains corpus-wide so same-URL siblings in other shows are visible.
 */
function runPublishDateBackfillTriage({
  touchedFiles, dryRun = false,
  repoRoot = path.resolve(__dirname, '..', '..'),
  run = spawnSync,
}) {
  const files = [...new Set(touchedFiles)].sort();
  if (dryRun || files.length === 0) return;

  const auditDir = path.join(repoRoot, 'data', 'audit');
  fs.mkdirSync(auditDir, { recursive: true });
  // A manifest avoids OS argument limits for thousand-review batches.
  const tempDir = fs.mkdtempSync(path.join(auditDir, '.publish-date-triage-'));
  try {
    const manifest = path.join(tempDir, 'files.json');
    fs.writeFileSync(manifest, JSON.stringify(files));
    const steps = [
      ['audit-cross-production.js'],
      ['auto-triage-cross-production.js', '--apply', `--files-from=${manifest}`],
      ['audit-review-contamination.js', '--gate'],
    ];
    for (const [script, ...args] of steps) {
      const isGate = script === 'audit-review-contamination.js';
      const result = run(process.execPath, [path.join(repoRoot, 'scripts', script), ...args], {
        cwd: repoRoot, ...(isGate ? { stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 } : { stdio: 'inherit' }),
      });
      if (isGate && result.stdout) process.stdout.write(result.stdout);
      if (isGate && !result.error && result.status === 1) {
        let report = null;
        try { report = JSON.parse(/^GATE-LEAKS: (.*)$/m.exec(result.stdout)[1]); } catch { /* the audit itself failed */ }
        const split = splitGateLeaks(report, files);
        if (split) {
          for (const f of split.mine) { undoDate(repoRoot, f, run); console.log(`Date not kept, it would place the review in another run: ${f}`); }
          for (const f of split.others) console.log(`Already filed under the wrong run before this batch, left for the rebuild guard: ${f}`);
          continue;
        }
      }
      if (result.error || result.status !== 0) {
        const reason = result.error?.message || result.signal || `exit ${result.status}`;
        throw new Error(`publishDate backfill safety check failed: ${script} (${reason})`);
      }
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

module.exports = { splitGateLeaks, runPublishDateBackfillTriage, scopeCrossProductionIssues };
