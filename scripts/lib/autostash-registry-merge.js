#!/usr/bin/env node
/**
 * BRO-9564: push-with-retry.sh autostash restore fallback. When a caller leaves a
 * tracked file modified but uncommitted and upstream changed it meanwhile, the
 * restore 3-way merges it. Files with a purpose-built merge in
 * core-data-merge-registry.js (alert-digest-queue.json, outlet-registry-staging.json,
 * ...) used to fall straight to an autostash-conflict row and lose the caller's edit;
 * this runs the SAME registry merge the rebase and Git Data API paths use.
 *
 *   node autostash-registry-merge.js <repo-path> <base-file> <ours-file> <theirs-file> <out-file>
 *
 * exit 0 = out-file written; exit 1 = no registry merge for the path, or it failed
 * (caller keeps its conflict handling). Never throws.
 */
'use strict';
const fs = require('fs');

function parseJsonl(text) {
  return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function mergeFiles(repoPath, baseFile, oursFile, theirsFile) {
  // The registry entry's own merge, NOT explicitMergerFor(): that wraps additions-only
  // entries in a rebase-time reconcile that keeps the caller's whole value for a shared key.
  const { findEntry } = require('./core-data-merge-registry.js');
  const entry = findEntry(repoPath, 'public-repo');
  // format 'text' logs/stamps keep the caller's existing handling (.gitattributes union / ours).
  if (!entry || typeof entry.merge !== 'function' || entry.localReconcile || entry.format === 'text') return null;
  const t = { merge: entry.merge, format: entry.format === 'jsonl' ? 'jsonl' : 'json', newline: entry.newline };
  const read = (f) => (t.format === 'jsonl' ? parseJsonl(fs.readFileSync(f, 'utf8')) : JSON.parse(fs.readFileSync(f, 'utf8')));
  // Upstream deleted the file (empty theirs): never resurrect it with a merge.
  if (!fs.readFileSync(theirsFile, 'utf8').trim()) return null;
  const ours = read(oursFile);
  const theirs = read(theirsFile);
  let base;
  // An empty base file means the path did not exist at the snapshot HEAD: no true base.
  try { base = fs.readFileSync(baseFile, 'utf8').trim() ? read(baseFile) : undefined; } catch { base = undefined; }
  if (base === undefined && t.merge.requiresTrueBase === true) return null;
  const result = t.merge.length >= 3 ? t.merge(ours, theirs, base) : t.merge(ours, theirs);
  if (entry.serialize) return entry.serialize(result.merged);
  return t.format === 'jsonl'
    ? result.merged.map((e) => JSON.stringify(e)).join('\n') + (result.merged.length ? '\n' : '')
    : JSON.stringify(result.merged, null, 2) + (t.newline ? '\n' : '');
}

function main(argv) {
  const [repoPath, baseFile, oursFile, theirsFile, outFile] = argv;
  if (!outFile) return 1;
  try {
    const text = mergeFiles(repoPath, baseFile, oursFile, theirsFile);
    if (text === null) return 1;
    fs.writeFileSync(outFile, text);
    return 0;
  } catch {
    return 1;
  }
}

module.exports = { mergeFiles };

if (require.main === module) require('./exit-flushed.js').exitFlushed(main(process.argv.slice(2)));
