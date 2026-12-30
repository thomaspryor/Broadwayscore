#!/usr/bin/env node
/**
 * Drop stale entries from the DATA-driven audit baselines (BRO-10134), plus the
 * help-flag one (hundreds of entries, so any script fix leaves one stale).
 *
 * A data fix removes a violation, nobody prunes data/audit/*-baseline.json, and
 * the stale-baseline live-data test goes red and files a card. check-corpus-drift.yml
 * runs this after its heals. --prune-stale only removes entries, never adds.
 *
 * Each audit is skipped when its input is partial: a half-checked-out corpus
 * makes every baselined hit look stale. Code-driven baselines (category
 * predicate, provider calls, venue guard, heal paths, bundle size) stay with
 * the author of the code change.
 *
 *   node scripts/prune-audit-baselines.js            # prune
 *   node scripts/prune-audit-baselines.js --list     # show which would run
 * Exit 1 when an audit's prune failed.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { corpusDirProblem } = require('./lib/list-show-dirs');
const { hasHelpFlag } = require('./lib/cli-help');
const { exitFlushed } = require('./lib/exit-flushed');

const ROOT = path.resolve(__dirname, '..');
const MIN_SHOW_DIRS = 1000;

const hasFiles = (dir) => { try { return fs.readdirSync(dir).some((f) => f.endsWith('.html')); } catch { return false; } };

/** Sources named by the aggregator baseline that have no archived pages here. */
function missingArchiveSources(root) {
  let known = [];
  try {
    known = JSON.parse(fs.readFileSync(path.join(root, 'data/audit/aggregator-archive-integrity-baseline.json'), 'utf8')).knownBad || [];
  } catch { return ['(baseline unreadable)']; }
  const sources = [...new Set(known.map((k) => String(k).split('/')[0]))];
  return sources.filter((s) => !hasFiles(path.join(root, 'data/aggregator-archive', s)));
}

/**
 * @returns {Array<{script:string, skip:string|null}>} one row per data-driven
 * audit; `skip` says why its inputs are not trustworthy enough to prune.
 */
function planPrune(root, { minShowDirs = MIN_SHOW_DIRS, runnerTemp = process.env.RUNNER_TEMP } = {}) {
  const has = (rel) => fs.existsSync(path.join(root, rel));
  const refused = runnerTemp && fs.existsSync(path.join(runnerTemp, '.skip-push-core-data'))
    ? 'core data was refused this run' : null;
  const shows = has('data/shows.json') ? refused : 'data/shows.json absent';
  const corpus = shows || corpusDirProblem(path.join(root, 'data/review-texts'), minShowDirs);
  const missing = shows ? [] : missingArchiveSources(root);
  const reviews = shows || (has('data/reviews.json') ? null : 'data/reviews.json absent');
  return [
    { script: 'audit-cv-flag-contradiction.js', skip: corpus },
    { script: 'audit-duplicate-shows.js', skip: corpus },
    { script: 'audit-sibling-title-misroute.js', skip: corpus },
    { script: 'audit-show-score-urls.js', skip: shows || (has('data/show-score-urls.json') ? null : 'data/show-score-urls.json absent') },
    { script: 'audit-aggregator-archive-integrity.js', skip: shows || (missing.length ? `archive sources absent: ${missing.join(', ')}` : null) },
    { script: 'audit-critic-outlets.js', skip: corpus },
    { script: 'audit-critic-splits.js', skip: reviews },
    { script: 'audit-orphaned-wrongprod-provenance.js', skip: corpus },
    { script: 'audit-help-flag-safety.js', skip: null }, // reads scripts/ only; removal-only
  ];
}

function main(argv) {
  if (hasHelpFlag(argv)) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); return 0; }
  let failed = 0;
  for (const { script, skip } of planPrune(ROOT)) {
    if (skip) { console.log(`::warning::prune skipped for ${script}: ${skip}`); continue; }
    if (argv.includes('--list')) { console.log(`would prune: ${script}`); continue; }
    const r = spawnSync(process.execPath, [path.join('scripts', script), '--prune-stale'], {
      cwd: ROOT, encoding: 'utf8', timeout: 180_000, maxBuffer: 64 * 1024 * 1024,
    });
    console.log(`--- ${script}\n${`${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').slice(-6).join('\n')}`);
    if (r.status !== 0) { failed++; console.log(`::warning::${script} --prune-stale exited ${r.status ?? r.signal}`); }
  }
  return failed ? 1 : 0;
}

if (require.main === module) exitFlushed(main(process.argv.slice(2)));

module.exports = { planPrune, missingArchiveSources };
