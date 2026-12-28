#!/usr/bin/env node
'use strict';
/**
 * validate-core-push.js (BRO-7976): validate-data.js for a job that edits
 * core data, refusing the push only for problems this job caused.
 *
 *   node scripts/validate-core-push.js --baseline   right after checkout, before
 *                                                   any edit; always exits 0
 *   node scripts/validate-core-push.js              in place of
 *                                                   `node scripts/validate-data.js`
 *
 *   ... --owns=commercial.json[,season-payback-history.json]
 *                                                   a job that edits those files too
 *
 * Exit 0: safe to push (clean, or only errors that were there before; a show
 * this job broke is put back first). Exit 1: refused, and validate-data.js's
 * .skip-push-core-data marker stays so push-core-data refuses too.
 * Rules: scripts/lib/core-push-gate.js.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { decideCorePush, changedRowKeys, OWNABLE_FILES } = require('./lib/core-push-gate');
const { changedCoreFiles } = require('./lib/core-data-sync-decision');
const { getShippedCoreFiles } = require('./lib/tracked-and-ignored-guard');
const { loadBaselineShows, computeChangedShowIds, revertOrRemoveShows } = require('./lib/shows-since-checkout-diff');

const USAGE = `validate-core-push.js: run validate-data.js; refuse only for errors this job introduced.

  --baseline   record the state before the job edits anything (always exits 0)
  --owns=F,F   core files besides shows.json this job edits (${OWNABLE_FILES.join(', ')})
  --help, -h   print this usage and exit
`;
const TMP = process.env.RUNNER_TEMP || '/tmp';
const SENTINEL = path.join(TMP, '.skip-push-core-data');
const BASELINE = path.join(TMP, 'validate-core-push-baseline.json');
// Test seams: VALIDATE_CORE_PUSH_SHOWS, VALIDATE_CORE_PUSH_SCRIPT.
const SHOWS_FILE = process.env.VALIDATE_CORE_PUSH_SHOWS || path.join(__dirname, '..', 'data', 'shows.json');
const DATA_DIR = path.dirname(SHOWS_FILE);
const SNAPSHOT_DIR = process.env.CORE_DATA_SNAPSHOT_DIR || '/tmp/core-data-snapshot';

function runValidate(args) {
  return new Promise((resolve) => {
    const script = process.env.VALIDATE_CORE_PUSH_SCRIPT || path.join(__dirname, 'validate-data.js');
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const take = (stream) => (chunk) => { output += chunk; stream.write(chunk); };
    child.stdout.setEncoding('utf8').on('data', take(process.stdout));
    child.stderr.setEncoding('utf8').on('data', take(process.stderr));
    child.on('error', (err) => resolve({ exitCode: 1, output: `${output}\n${err.message}` }));
    // A killed child has code null: never a pass.
    child.on('close', (code) => resolve({ exitCode: code === null ? 1 : code, output }));
  });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// [] for a file with no per-show rows; null when either copy cannot be read.
function rowsChanged(file) {
  const before = readJson(path.join(SNAPSHOT_DIR, file));
  const after = readJson(path.join(DATA_DIR, file));
  if (!before || !after) return null;
  return file === 'commercial.json' ? changedRowKeys(before, after) : [];
}

function summary(line) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

async function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  if (argv.includes('--baseline')) {
    // --dry-run: no auto-fix, audit file or push-refusal marker from this pass.
    const run = await runValidate(['--dry-run']);
    fs.writeFileSync(BASELINE, JSON.stringify(run));
    console.log(`Recorded the validation state before this job (exit ${run.exitCode}).`);
    return 0;
  }

  const ownsArg = argv.find((a) => a.startsWith('--owns='));
  const owns = ownsArg ? ownsArg.slice('--owns='.length).split(',').filter(Boolean) : [];
  const notOwnable = owns.filter((f) => !OWNABLE_FILES.includes(f));
  if (notOwnable.length) {
    console.log(`::error::--owns does not accept ${notOwnable.join(', ')} (only ${OWNABLE_FILES.join(', ')})`);
    fs.writeFileSync(SENTINEL, 'validate-core-push.js: bad --owns value\n');
    return 1;
  }

  const { createShowsWriteGuard } = require('./lib/shows-write-guard');
  const { loadShows, saveShows } = createShowsWriteGuard(SHOWS_FILE);
  // Read once and remove, so a later run without --baseline (one machine, no
  // per-job RUNNER_TEMP) can never compare against an old one.
  const baseline = readJson(BASELINE);
  fs.rmSync(BASELINE, { force: true });
  const markerWasThere = fs.existsSync(SENTINEL);
  const snapshotShows = (() => {
    try { return loadBaselineShows(path.join(SNAPSHOT_DIR, 'shows.json')); } catch { return null; }
  })();
  const decide = (run, afterRevert) => {
    const otherCoreFilesChanged = changedCoreFiles(getShippedCoreFiles().filter((f) => f !== 'shows.json'), { snapshotDir: SNAPSHOT_DIR, dataDir: DATA_DIR }).changed;
    return decideCorePush({
      baseline,
      postOutput: run.output,
      postExitCode: run.exitCode,
      changedShowIds: snapshotShows && computeChangedShowIds(snapshotShows, loadShows().shows),
      otherCoreFilesChanged,
      ownedRowsChanged: Object.fromEntries(owns.filter((f) => otherCoreFilesChanged.includes(f)).map((f) => [f, rowsChanged(f)])),
      afterRevert,
    });
  };

  let run = await runValidate([]);
  if (run.exitCode === 0) return 0;
  if (markerWasThere) {
    console.log('::error::An earlier step in this job already refused the push; leaving that in place.');
    return 1;
  }
  let decision = decide(run, false);
  if (decision.action === 'revert') {
    const ids = decision.revertIds;
    console.log(`::warning::Holding back this job's edits to ${ids.join(', ')}: ${decision.reason}`);
    summary(`- Held back this job's edits to \`${ids.join('`, `')}\` (they fail validation); the rest still ships.`);
    const data = loadShows();
    data.shows = revertOrRemoveShows(data.shows, snapshotShows, ids);
    saveShows(data, { allowShrink: true });
    run = await runValidate([]);
    decision = decide(run, true);
  }
  if (decision.action !== 'push') {
    console.log(`::error::Not safe to push core data: ${decision.reason}`);
    return 1;
  }
  if (run.exitCode !== 0) {
    const list = decision.preExisting.slice(0, 5).join(' | ').slice(0, 800);
    console.log(`::warning::Pushing this job's edits. ${decision.preExisting.length} validation error(s) were there before it ran: ${list}`);
    summary(`- ${decision.preExisting.length} validation error(s) already there before this job ran, not caused by it: ${list}`);
  }
  fs.rmSync(SENTINEL, { force: true });
  return 0;
}

main().then((code) => { process.exitCode = code; }, (err) => {
  console.error(err);
  process.exitCode = 1;
});
