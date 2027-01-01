#!/usr/bin/env node
/**
 * check-cross-outlet-attribution-drift.js — card #1550 (Notion 3bd637c5-416f-81b0).
 *
 * audit-cross-outlet-attributions.test.mjs's four assertions (base scan,
 * --include-fulltext, --playbill-bleed, and the wrongAttribution-contradiction
 * guard) only ran when someone manually invoked them or edited the audited
 * script itself (test.yml path-lists the .js file, not a schedule) — the
 * count silently drifted from 0 to 11 suspects between two manual recheck
 * sessions (task #1006). This runs that test file on the daily
 * data-health-check.yml cron (which already checks out data/review-texts)
 * and persists a snapshot health-check.js's digest can read.
 *
 * SHADOW: reports only, never fixes or reopens anything — drift is expected
 * as new reviews arrive; a hard CI gate would redden main on legitimate data,
 * not a regression.
 *
 *   node scripts/check-cross-outlet-attribution-drift.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `check-cross-outlet-attribution-drift.js — run the cross-outlet attribution
audit assertions and persist a snapshot for the daily health digest. SHADOW mode:
reports only, never fixes anything, and never fails its step.

Usage:
  node scripts/check-cross-outlet-attribution-drift.js        run the check, write the snapshot
  node scripts/check-cross-outlet-attribution-drift.js --help print this usage and exit

Snapshot: data/audit/cross-outlet-attribution-drift.json
`;

const REPO = path.join(__dirname, '..');
const TEST_FILE = path.join('scripts', 'audit-cross-outlet-attributions.test.mjs');
const SNAPSHOT_PATH = path.join(REPO, 'data', 'audit', 'cross-outlet-attribution-drift.json');
const OUTPUT_TAIL_CHARS = 4000; // enough for a failed assertion's diff, not the whole TAP log

function runTest() {
  try {
    const stdout = execFileSync(
      process.execPath,
      ['--test', '--test-timeout', '120000', TEST_FILE],
      { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return { exitCode: 0, output: stdout };
  } catch (err) {
    // node --test exits non-zero on any failing/skipped-as-failed assertion;
    // stdout still carries the full TAP/spec report with the failure detail.
    return { exitCode: typeof err.status === 'number' ? err.status : 1, output: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

// Reporter-agnostic (TAP on Node 20, spec on Node 22+ — same gotcha test.yml's
// own node-batch runner works around): match both `# skipped N` and `ℹ skipped N`.
function parseCount(output, label) {
  const m = new RegExp(`^[#ℹ] ${label} (\\d+)`, 'm').exec(output);
  return m ? Number(m[1]) : null;
}

/**
 * BRO-10359: the cases behind a failed run, so each has its own clock in the digest (scripts/lib/health-first-seen.js).
 * Without them, a review flagged 13 minutes after it arrived read as a problem "since Dec 18", while the repair that
 * confirmed it an hour later had not had a turn. `files` are the three scans' suspects; a failed assertion the scans do
 * not explain is a case of its own. Returns null (the row keeps the category clock: shown) when a failure has no name.
 */
function casesOf({ output, files }) {
  const failed = [...String(output || '').matchAll(/^(?:not ok \d+ - |✖ )(.+?)(?: \([\d.]+ms\))?$/gm)].map((m) => m[1].trim()).filter((n) => n !== 'failing tests:');
  const count = parseCount(output, 'fail');
  const names = [...new Set(failed)];
  if (!names.length || names.length !== count) return null;
  const SCANS = /suspects remain|byline-bleed groups remain/;
  const scanned = names.filter((n) => SCANS.test(n));
  if (scanned.length && !files.length) return null;
  return [...files, ...names.filter((n) => !SCANS.test(n)).map((n) => `assertion: ${n}`)];
}

const NEW_TEXT_MS = 48 * 3_600_000;
/**
 * Dated only when the text came in within the last two days: it cannot have been doubted before that. An older review can
 * become doubtful today (its name was filled in, or a second credit arrived), so it stays undated and its first sighting counts.
 */
function dated(key, readReview, nowMs = Date.now()) {
  let d = null;
  try { d = readReview(key); } catch { /* not a review file, or gone */ }
  const since = d && (d.textFetchedAt || d.firstSeenAt);
  return nowMs - Date.parse(since || '') < NEW_TEXT_MS ? { key, since } : { key };
}

/** What health-check.js puts on the row; undefined for a snapshot without cases. */
const driftItems = (snap) => (snap && Array.isArray(snap.cases) && snap.cases.length ? snap.cases : undefined);

/** The snapshot for one test run. `suspects` lists the scans' files and is only called for a failed run. */
function buildSnapshot({ exitCode, output }, { suspects, readReview }) {
  const passed = exitCode === 0;
  const total = parseCount(output, 'tests');
  const skipped = parseCount(output, 'skipped');
  // If `node --test`'s summary line format changes entirely (not just the
  // TAP-vs-spec prefix parseCount already tolerates), total stays null. A
  // silent fallback here would let a genuinely-skipped run (data/review-texts
  // missing, exitCode 0) misreport as "PASS (no unreviewed suspects)" instead
  // of surfacing that the parser itself needs updating.
  const summaryUnparseable = total === null;
  const allSkipped = !summaryUnparseable && skipped !== null && skipped === total;
  let cases = null;
  if (!passed && !summaryUnparseable) {
    try { cases = casesOf({ output, files: suspects() }); } catch (err) { console.log(`cases not listed: ${err.message}`); }
  }
  return {
    updatedAt: new Date().toISOString(),
    exitCode,
    passed,
    allSkipped,
    summaryUnparseable,
    total,
    skipped,
    ...(cases ? { cases: cases.map((c) => dated(c, readReview)) } : {}),
    outputTail: output.length > OUTPUT_TAIL_CHARS ? output.slice(-OUTPUT_TAIL_CHARS) : output,
  };
}

function main() {
  // --help/-h BEFORE runTest(): this script shells out to a 120s `node --test`
  // pass over the whole review corpus and then writes a snapshot file, which
  // is exactly the "real side effects on --help" class test.yml's help-flag
  // safety audit blocks on (it reddened Lint Workflows in run 31857433854).
  // Same pattern as classify-unscored-blocked-url.js / collect-review-texts.js.
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log(USAGE);
    return;
  }
  const snapshot = buildSnapshot(runTest(), {
    suspects: () => [...require('./settle-cross-outlet-bylines').auditSuspects()],
    readReview: (rel) => JSON.parse(fs.readFileSync(path.join(REPO, 'data', 'review-texts', rel), 'utf8')),
  });
  const { exitCode, passed, allSkipped, summaryUnparseable } = snapshot;
  fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
  fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2) + '\n');
  if (summaryUnparseable) {
    console.log(`cross-outlet attribution drift check: UNKNOWN (could not parse node --test summary; exit ${exitCode}) — snapshot written to ${path.relative(REPO, SNAPSHOT_PATH)}`);
  } else if (allSkipped) {
    console.log('cross-outlet attribution drift check: SKIPPED (data/review-texts not present in this checkout)');
  } else if (passed) {
    console.log('cross-outlet attribution drift check: PASS (no unreviewed suspects)');
  } else {
    console.log(`cross-outlet attribution drift check: FAIL (exit ${exitCode}) — snapshot written to ${path.relative(REPO, SNAPSHOT_PATH)}`);
  }
  // Never fails the step — this is a shadow-mode report. The digest check in
  // health-check.js is what surfaces drift to a human.
  process.exitCode = 0;
}

module.exports = { parseCount, casesOf, dated, driftItems, buildSnapshot };

if (require.main === module) main();
