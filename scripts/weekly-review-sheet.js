#!/usr/bin/env node
'use strict';
/**
 * Build the rows for the weekly volunteer review sheet.
 *
 *   node scripts/weekly-review-sheet.js --since=2026-11-24T19:54:52Z [--out=rows.json] [--max-updates=120]
 *
 * Compares data/shows.json now with data/shows.json as of --since (a date means
 * 00:00 UTC, or a full UTC timestamp), read from the private core-data repo
 * (needs GH_TOKEN or REVIEW_TEXTS_TOKEN unless --baseline-file is given).
 * Stateless: no snapshot file to keep. Refuses an empty or implausibly small baseline.
 * Prints a JSON summary on stdout: { since, baselineCommit, currentAsOf, counts, out }
 * (the full result, with rows, when --out is not given).
 *
 *   node scripts/weekly-review-sheet.js --thin-listings [--out=rows.json]
 *
 * Instead of a diff, lists open and in-previews shows whose cast or creative team looks thin
 * (fewer than 3 cast, no director, fewer than 3 creative team). No --since or baseline needed.
 *
 *   node scripts/weekly-review-sheet.js --corrections-file=values.json [--out=review.json]
 *
 * Prepare review items and suggested status updates from a JSON array of sheet
 * rows including the header. This does not write to the sheet or apply changes.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
require('./lib/cli-help').exitOnHelp(module);
const {
  HEADER, THIN_HEADER, DEFAULT_MAX_UPDATES, diffShows, thinListings, assertSaneBaseline, parseSince, scrubSecrets, processCorrections,
} = require('./lib/weekly-review-sheet');

const LOOKBACK_DAYS = [3, 14, 60];

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

/** Run git with stderr captured (so it can be scrubbed) and the token passed through the environment only. */
function git(cwd, args, env) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env },
  });
}

/** Fetch the core-data history before the cutoff into a throwaway repo and read shows.json at that point. */
function loadBaselineFromDataRepo(sinceMs) {
  const token = process.env.REVIEW_TEXTS_TOKEN || process.env.GH_TOKEN;
  if (!token) throw new Error('Set GH_TOKEN or REVIEW_TEXTS_TOKEN (or pass --baseline-file) to read the core-data history.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-sheet-data-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  const onSignal = () => { cleanup(); process.exit(130); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  // The token lives only in this process environment: not in argv, the remote URL or .git/config.
  const env = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
  try {
    git(dir, ['init', '-q', '.'], env);
    git(dir, ['remote', 'add', 'origin', 'https://github.com/thomaspryor/broadway-scorecard-data.git'], env);
    git(dir, ['config', 'remote.origin.promisor', 'true'], env);
    git(dir, ['config', 'remote.origin.partialclonefilter', 'blob:none'], env);
    const before = new Date(sinceMs).toISOString();
    for (const days of LOOKBACK_DAYS) {
      const from = new Date(sinceMs - days * 86400000).toISOString().slice(0, 10);
      git(dir, ['fetch', '-q', '--filter=blob:none', `--shallow-since=${from}`, 'origin', 'main'], env);
      const commit = git(dir, ['rev-list', '-1', `--before=${before}`, 'FETCH_HEAD', '--', 'shows.json'], env).trim();
      if (commit) return { commit, data: JSON.parse(git(dir, ['show', `${commit}:shows.json`], env)) };
    }
    throw new Error(`No shows.json commit found in the ${LOOKBACK_DAYS[LOOKBACK_DAYS.length - 1]} days before ${before}.`);
  } catch (err) {
    throw new Error(scrubSecrets(err.stderr ? `${err.message}\n${err.stderr}` : err.message, token));
  } finally {
    cleanup();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

/** --thin-listings: one-off list of open / in-previews shows with a thin cast or creative team listing. No baseline needed. */
function runThinListings() {
  const currentFile = arg('current-file', path.join(__dirname, '..', 'data', 'shows.json'));
  const current = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
  const { rows, counts } = thinListings(current.shows);
  const currentAsOf = (current._meta && current._meta.lastUpdated) || null;
  const out = arg('out');
  if (out) fs.writeFileSync(out, JSON.stringify({ currentAsOf, header: THIN_HEADER, counts, rows }, null, 2));
  console.log(JSON.stringify(out ? { currentAsOf, counts, out } : { currentAsOf, header: THIN_HEADER, counts, rows }));
}

function main() {
  const correctionsFile = arg('corrections-file');
  if (correctionsFile) {
    const result = processCorrections(JSON.parse(fs.readFileSync(correctionsFile, 'utf8')));
    const out = arg('out');
    if (out) {
      fs.writeFileSync(out, JSON.stringify(result, null, 2), { mode: 0o600 });
      console.log(JSON.stringify({ corrections: result.corrections.length, updates: result.updates.length, out }));
    } else console.log(JSON.stringify(result));
    return;
  }
  if (process.argv.includes('--thin-listings')) { runThinListings(); return; }
  const since = arg('since');
  const sinceMs = parseSince(since);
  const maxUpdates = Number(arg('max-updates', DEFAULT_MAX_UPDATES));
  if (sinceMs === null || !Number.isInteger(maxUpdates) || maxUpdates < 1) {
    console.error('Usage: weekly-review-sheet.js --since=YYYY-MM-DD|YYYY-MM-DDTHH:MM:SSZ (not in the future) [--out=file] [--max-updates=N>=1] [--baseline-file=path] [--current-file=path]');
    process.exit(2);
  }
  const currentFile = arg('current-file', path.join(__dirname, '..', 'data', 'shows.json'));
  const current = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
  const baselineFile = arg('baseline-file');
  const baseline = baselineFile
    ? { commit: 'file', data: JSON.parse(fs.readFileSync(baselineFile, 'utf8')) }
    : loadBaselineFromDataRepo(sinceMs);

  assertSaneBaseline(baseline.data && baseline.data.shows, current.shows);
  const { rows, counts } = diffShows(baseline.data.shows, current.shows, { maxUpdates });
  const currentAsOf = (current._meta && current._meta.lastUpdated) || null;
  const result = { since, baselineCommit: baseline.commit, currentAsOf, header: HEADER, counts, rows };
  const out = arg('out');
  if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(out ? { since, baselineCommit: baseline.commit, currentAsOf, counts, out } : result));
}

try {
  main();
} catch (err) {
  console.error(`weekly-review-sheet: ${err.message}`);
  process.exit(1);
}
