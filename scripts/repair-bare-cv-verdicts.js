#!/usr/bin/env node
'use strict';
/**
 * repair-bare-cv-verdicts.js (BRO-9746): give bare contentVerification verdicts (flags only, no
 * confidence, reasoning or date) their stripped fields back from the review file's own git history
 * in the private review-texts repo. Rules: scripts/lib/bare-cv-repair.js.
 *
 * Two steps, because CI checks review-texts out at depth 1 and has no history to walk:
 *   node scripts/repair-bare-cv-verdicts.js --build-manifest=PATH [--history-repo=DIR]
 *     walk the history (a full, or `git clone --bare --filter=blob:none`, clone) and write which old
 *     blob holds each file's verdict. File names and blob ids only, never review or verdict text.
 *   node scripts/repair-bare-cv-verdicts.js --manifest=PATH [--apply --max=N]
 *     fetch those blobs by id, re-check every rule on the live file, and with --apply write through
 *     safeWriteReview. Dry run by default. Idempotent: a file no longer bare is skipped.
 *     --max=N  refuse to write when more than N files would change
 *     Exits 1 when a write failed, or when nothing was restored now or by an earlier run.
 *   node scripts/repair-bare-cv-verdicts.js --count [--max=N]   exit 1 when more than N are bare
 * Common: --review-texts-dir=DIR (default REVIEW_TEXTS_DIR or data/review-texts). Prints names and counts only.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execFileSync, spawn } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { isBareVerdict, findSourceVerdict, holdReason, decideRestore } = require('./lib/bare-cv-repair');

const argv = process.argv.slice(2);
const arg = (n) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const RT = path.resolve(arg('review-texts-dir') || process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts'));
const OID_RE = /^[0-9a-f]{40}$/;
const REL_RE = /^[^/_.][^/]*\/[^/]+\.json$/;

const readJson = (fp) => { try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; } };

function bareFiles() {
  const out = [];
  for (const d of fs.readdirSync(RT).sort()) {
    if (d.startsWith('_') || d.startsWith('.')) continue;
    let names = [];
    try { names = fs.readdirSync(path.join(RT, d)); } catch { continue; }
    for (const f of names) {
      const rel = `${d}/${f}`;
      if (!REL_RE.test(rel)) continue;
      const rec = readJson(path.join(RT, rel));
      if (rec && isBareVerdict(rec.contentVerification)) out.push(rel);
    }
  }
  return out;
}

/** Read blobs by id from a clone, fetching in one request those it lacks (depth-1 or blob-less clone). */
function readBlobs(repo, oids) {
  const uniq = [...new Set(oids)];
  if (!uniq.length) return new Map();
  const git = (args, input) => execFileSync('git', ['-C', repo, '-c', 'gc.auto=0', '-c', 'fetch.negotiationAlgorithm=noop', ...args], {
    input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 2 ** 31 - 1, timeout: 240000, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
  let missing = uniq;
  try {
    missing = git(['cat-file', '--batch-check'], uniq.join('\n') + '\n').toString().split('\n')
      .filter((l) => l.endsWith(' missing')).map((l) => l.split(' ')[0]);
  } catch { /* a blob-less clone dies on the first absent blob: ask for them all */ }
  for (let i = 0; i < missing.length; i += 2000) {
    git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--stdin', 'origin'], missing.slice(i, i + 2000).join('\n') + '\n');
  }
  const buf = git(['cat-file', '--batch'], uniq.join('\n') + '\n');
  const out = new Map();
  for (let at = 0; at < buf.length;) {
    const nl = buf.indexOf(10, at);
    const [oid, type, size] = buf.toString('utf8', at, nl).split(' ');
    if (type === 'missing') { at = nl + 1; continue; }
    const end = nl + 1 + Number(size);
    try { out.set(oid, JSON.parse(buf.toString('utf8', nl + 1, end))); } catch { /* not a JSON record */ }
    at = end + 1;
  }
  return out;
}

/**
 * Every earlier blob of each file, newest first, from one walk of the whole history. A rename is
 * followed as "added in a commit that deleted other files of the same show": the same-url rule then
 * picks the real predecessor. Never across shows, a verdict judges a review against one show.
 */
async function walkHistory(repo, files) {
  const versions = new Map(files.map((f) => [f, []]));
  const tracked = new Map(files.map((f) => [f, new Set([f])])); // path -> files whose history it is part of
  const flush = (commit, rows) => {
    const follow = [];
    for (const { status, oid, file } of rows) {
      const owners = tracked.get(file);
      if (!owners || status === 'D') continue;
      for (const o of owners) versions.get(o).push({ commit, blob: oid });
      if (status !== 'A') continue;
      const dir = `${path.posix.dirname(file)}/`;
      for (const r of rows) if (r.status === 'D' && r.file.startsWith(dir)) follow.push([r.file, owners]);
    }
    for (const [file, owners] of follow) tracked.set(file, new Set([...(tracked.get(file) || []), ...owners]));
  };
  const child = spawn('git', ['-C', repo, '-c', 'core.quotePath=false', 'log', '--raw', '--no-renames', '--no-abbrev', '--format=C %H', 'HEAD'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  let commit = null; let rows = [];
  for await (const line of readline.createInterface({ input: child.stdout })) {
    if (line.startsWith('C ')) { flush(commit, rows); commit = line.slice(2); rows = []; continue; }
    const m = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) ([A-Z])\d*\t(.+)$/.exec(line);
    if (m) rows.push({ oid: m[1], status: m[2], file: m[3] });
  }
  flush(commit, rows);
  if (await closed) throw new Error('git log failed');
  return versions;
}

async function buildManifest(out) {
  const repo = path.resolve(arg('history-repo') || RT);
  if (execFileSync('git', ['-C', repo, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim() === 'true') {
    console.error(`✗ ${repo} is shallow; pass --history-repo=<full or blob-less clone>`);
    return 1;
  }
  const files = bareFiles();
  const versions = await walkHistory(repo, files);
  const blobs = readBlobs(repo, [...versions.values()].flat().map((v) => v.blob));
  const entries = []; const held = []; let none = 0;
  for (const rel of files) {
    const cur = readJson(path.join(RT, rel));
    const hist = versions.get(rel);
    const { index: i, supersededBy } = findSourceVerdict(cur, hist.map((v) => blobs.get(v.blob)));
    if (i < 0) { none++; continue; }
    const hold = supersededBy >= 0 ? 'a newer full verdict disagrees with the matching one' : holdReason(cur, blobs.get(hist[i].blob));
    if (hold) { held.push(rel); console.log(`  held ${rel}: ${hold}`); continue; }
    entries.push({ file: rel, blob: hist[i].blob, commit: hist[i].commit });
  }
  const counts = { bare: files.length, restorable: entries.length, held: held.length, noFullVerdict: none };
  fs.writeFileSync(out, `${JSON.stringify({ card: 'BRO-9746', counts, entries, held }, null, 1)}\n`);
  console.log(`[repair-bare-cv] ${JSON.stringify(counts)} -> ${out}`);
  return 0;
}

/**
 * Restore each entry with one read, check and write per file: another job may have written the file
 * since the count, so nothing read earlier is reused. `read`/`write` are injectable for tests.
 * Returns how many entries ended in each state ('restored', 'failed', or decideRestore's state).
 */
function restoreEntries(entries, blobs, { read, write, log = console.log }) {
  const tally = {};
  for (const e of entries) {
    const cur = read(e.file);
    const { state, add } = decideRestore(cur, blobs.get(e.blob));
    let end = state;
    if (state === 'restore') {
      const w = write(e.file, { ...cur, contentVerification: { ...cur.contentVerification, ...add } });
      const cv = (read(e.file) || {}).contentVerification || {};
      const stuck = Object.keys(add).every((k) => JSON.stringify(cv[k]) === JSON.stringify(add[k]));
      end = (w && w.wrote === false) || !stuck ? 'failed' : 'restored';
      if (end === 'failed') log(`  ✗ ${e.file}: ${(w && w.skipped) || 'write did not stick'}`);
    }
    tally[end] = (tally[end] || 0) + 1;
  }
  return tally;
}

function applyManifest(file) {
  const apply = argv.includes('--apply');
  const max = arg('max') === null ? null : Number(arg('max'));
  if (apply && max === null) { console.log('✗ --apply requires --max=N (run the dry run first)'); return 1; }
  const { entries } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bad = entries.find((e) => !REL_RE.test(e.file) || !OID_RE.test(e.blob));
  if (bad) { console.log(`✗ bad manifest entry: ${JSON.stringify(bad)}`); return 1; }
  const blobs = readBlobs(RT, entries.map((e) => e.blob));
  const read = (rel) => readJson(path.join(RT, rel));
  // Counted first, without keeping what was read, so --max can refuse before the first write.
  let tally = {};
  for (const e of entries) { const { state } = decideRestore(read(e.file), blobs.get(e.blob)); tally[state] = (tally[state] || 0) + 1; }
  if (max !== null && (tally.restore || 0) > max) { console.log(`✗ ${tally.restore} file(s) would change, more than --max=${max}; nothing written`); return 1; }
  if (apply) {
    const { safeWriteReview } = require('./lib/review-write-guard');
    tally = restoreEntries(entries, blobs, { read, write: (rel, rec) => safeWriteReview(path.join(RT, rel), rec) });
  }
  const { restore = 0, restored = 0, failed = 0, 'already restored': already = 0, ...skipped } = tally;
  console.log(`[repair-bare-cv] ${apply ? 'applied' : 'dry run'}: ${entries.length} in manifest, ${apply ? `${restored} restored` : `${restore} restorable`}, ${already} already restored, ${failed} failed, skipped ${JSON.stringify(skipped)}`);
  if (apply && !already && !restored) { console.log('✗ nothing was restored, now or by an earlier run'); return 1; }
  return failed ? 1 : 0;
}

async function main() {
  if (hasHelpFlag(argv)) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); return 0; }
  if (arg('max') !== null && !/^\d+$/.test(arg('max'))) { console.error(`✗ --max must be a whole number, got "${arg('max')}"`); return 2; }
  if (argv.includes('--count')) {
    const n = bareFiles().length; const max = Number(arg('max') || 0);
    console.log(`[repair-bare-cv] ${n} bare verdict(s) (max ${max})`);
    return n > max ? 1 : 0;
  }
  if (arg('build-manifest')) return buildManifest(path.resolve(arg('build-manifest')));
  if (arg('manifest')) return applyManifest(path.resolve(arg('manifest')));
  console.log('Pass --build-manifest=PATH, --manifest=PATH or --count (see --help)');
  return 2;
}

if (require.main === module) main().then((c) => { process.exitCode = c; }, (e) => { console.error(`✗ ${e.message}`); process.exitCode = 1; });

module.exports = { walkHistory, readBlobs, restoreEntries };
