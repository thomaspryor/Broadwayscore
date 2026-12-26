#!/usr/bin/env node
'use strict';
// BRO-8906: after the lane step, reset every dirty TRACKED file except the ones a later step of the night job stages.
// Why: the core-data checkout and the lane's local rebuild overwrite tracked public files (public/data, data/audience-reviews-lbo.json,
// data/awards.json ...). Nothing pushes them, but push-with-retry.sh sets dirty tracked files aside (autostash) and conflicts when
// main moves, which is what ended the Galileo night 2026-12-06. A hard-coded list of leftovers only fixes the files seen so far.
//
// KEEP_PATHS is derived from the job's own `git add` lines; tests/unit/lane-runner-stop-margin.test.mjs fails if they drift apart.
// A path ending in "/" is a directory prefix.

const { spawnSync } = require('child_process');

const KEEP_PATHS = [
  'data/opening-night/lane-stood-down/', // step "Record lane stood down"
  'data/audit/alert-ledger.json', // step "Commit alert ledger"
  'data/audit/alert-digest-queue.json',
  'data/audit/alert-router-attempts.jsonl',
  'data/audit/scraper-spend-ledger.jsonl', // action commit-scraper-spend-ledger
  'data/audit/gemini-usage-ledger.jsonl',
  'data/audit/cross-show-url-holds.jsonl',
];

function isKept(p, keep = KEEP_PATHS) {
  return keep.some((k) => (k.endsWith('/') ? p.startsWith(k) : p === k));
}

/** Pure: the dirty paths this step should reset. */
function pathsToDiscard(dirty, keep = KEEP_PATHS) {
  return dirty.filter((p) => p && !isKept(p, keep));
}

function git(args) {
  return spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function main() {
  // --no-renames: a rename lists only its new name, which would leave the old path dirty.
  const r = git(['diff', '--name-only', '-z', '--no-renames']);
  if (r.status !== 0) { console.log(`::warning::could not list dirty files: ${(r.stderr || '').trim()}`); return 0; }
  const dirty = r.stdout.split('\0').filter(Boolean);
  const drop = pathsToDiscard(dirty);
  const kept = dirty.length - drop.length;
  for (let i = 0; i < drop.length; i += 200) {
    const c = git(['--literal-pathspecs', 'checkout', '--', ...drop.slice(i, i + 200)]);
    if (c.status !== 0) console.log(`::warning::git checkout failed for a batch: ${(c.stderr || '').trim()}`);
  }
  console.log(`::notice::lane leftovers discarded: ${drop.length} dirty tracked file(s) reset, ${kept} kept for later steps to stage`);
  for (const p of drop.slice(0, 20)) console.log(`  reset ${p}`);
  return 0;
}

if (require.main === module) require('../exit-flushed.js').exitFlushed(main());
module.exports = { KEEP_PATHS, isKept, pathsToDiscard };
