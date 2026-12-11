#!/usr/bin/env node
'use strict';
/**
 * Build the rows for the weekly volunteer review sheet.
 *
 *   node scripts/weekly-review-sheet.js --since=2026-11-24 [--out=rows.json] [--max-updates=80]
 *
 * Compares data/shows.json now with data/shows.json as of 00:00 UTC on --since,
 * read from the private core-data repo (needs GH_TOKEN or REVIEW_TEXTS_TOKEN
 * unless --baseline-file is given). Stateless: no snapshot file to keep.
 * Prints a JSON summary on stdout: { header, rows, counts, since, baselineCommit }.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { HEADER, diffShows } = require('./lib/weekly-review-sheet');

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function git(cwd, args, opts = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
}

/** Fetch the core-data history since the cutoff into a throwaway repo and read shows.json at that point. */
function loadBaselineFromDataRepo(since) {
  const token = process.env.REVIEW_TEXTS_TOKEN || process.env.GH_TOKEN;
  if (!token) throw new Error('Set GH_TOKEN or REVIEW_TEXTS_TOKEN (or pass --baseline-file) to read the core-data history.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-sheet-data-'));
  try {
    const url = `https://x-access-token:${token}@github.com/thomaspryor/broadway-scorecard-data.git`;
    git(dir, ['init', '-q', '.']);
    git(dir, ['remote', 'add', 'origin', url]);
    git(dir, ['config', 'remote.origin.promisor', 'true']);
    git(dir, ['config', 'remote.origin.partialclonefilter', 'blob:none']);
    const from = new Date(Date.parse(`${since}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
    git(dir, ['fetch', '-q', '--filter=blob:none', `--shallow-since=${from}`, 'origin', 'main'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const commit = git(dir, ['rev-list', '-1', `--before=${since} 00:00 +0000`, 'FETCH_HEAD', '--', 'shows.json']).trim();
    if (!commit) throw new Error(`No shows.json commit found before ${since}.`);
    return { commit, data: JSON.parse(git(dir, ['show', `${commit}:shows.json`])) };
  } catch (err) {
    // Never leak the token through an error message.
    throw new Error(String(err.message).split(token).join('***'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const since = arg('since');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since || '')) {
    console.error('Usage: weekly-review-sheet.js --since=YYYY-MM-DD [--out=file] [--max-updates=N] [--baseline-file=path] [--current-file=path]');
    process.exit(2);
  }
  const currentFile = arg('current-file', path.join(__dirname, '..', 'data', 'shows.json'));
  const current = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
  const baselineFile = arg('baseline-file');
  const baseline = baselineFile
    ? { commit: 'file', data: JSON.parse(fs.readFileSync(baselineFile, 'utf8')) }
    : loadBaselineFromDataRepo(since);

  const { rows, counts } = diffShows(baseline.data.shows, current.shows, { maxUpdates: Number(arg('max-updates', 80)) });
  const result = { since, baselineCommit: baseline.commit, header: HEADER, counts, rows };
  const out = arg('out');
  if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(out ? { since, baselineCommit: baseline.commit, counts, out } : result));
}

main();
