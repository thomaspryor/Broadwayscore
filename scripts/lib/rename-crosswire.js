#!/usr/bin/env node
'use strict';
/**
 * rename-crosswire.js (BRO-6594): undo git rename-detection cross-wiring in
 * push-with-retry.sh.
 *
 * In the data repos a file's PATH is its identity (show/outlet--critic.json,
 * _pending/<show>/<outlet>--<hash>.json). git's merge machinery (ort) pairs a
 * deleted file with a DIFFERENT, similar-looking added file as a "rename", and
 * ort ignores both `-X no-renames` and `merge.renames=false` (measured on git
 * 2.43), so no config knob turns it off. Two concurrent poller runs that both
 * drained the same pending stub and each added a different new stub produced
 * a rename/rename(1to2): in run 41013824281 every strategy failed and 29 review
 * files were lost; in the simpler shape the rebase SUCCEEDS and writes our
 * stub's content into the remote's stub path (silent loss of a review).
 *
 * `git diff --no-renames` DOES honour the flag, so the invariant is checked
 * on paths, not on git's rename guesses:
 *   - a path our outgoing commits (base..ours) never touched must end up
 *     exactly as the remote has it;
 *   - a path only we touched (remote base..remote never touched it) must end
 *     up exactly as our pre-resolution head has it;
 *   - any other path both sides touched is left to the existing resolution logic.
 *
 * This is precisely what a rename-free three-way merge yields for the
 * one-sided paths, so on any merge that rename detection did not distort it
 * is a no-op.
 *
 * BRO-10081, a both-touched shape no resolver sees: the remote renamed A to B,
 * we edited A and already held an identical B. git merges the rename into B,
 * writes nested (8-character) conflict markers there and stages it as clean,
 * with exit 0 and no unmerged entry. `repair --broken-json` redoes that merge
 * field by field: remote's B, plus what we changed in A.
 *
 * CLI (all refs are commit-ish):
 *   node rename-crosswire.js side   <path> --base B --ours O --remote R
 *        prints remote|ours|both
 *   node rename-crosswire.js repair --base B --ours O --remote R
 *        rewrites the index + worktree for every one-sided path whose HEAD
 *        content differs from its expected side; prints one line per path and
 *        a final `REPAIRED=<n>` line. The caller commits.
 *   node rename-crosswire.js repair --broken-json --ours O --remote R
 *        rewrites only *.json paths left with conflict markers by the rename
 *        collision above (both sides hold the same valid copy, and the remote
 *        renamed the same article onto it, by URL). Anything else is left alone, so the
 *        caller's own JSON check must still run.
 * Fail-open: any git error prints a warning and exits 0 with REPAIRED=0.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const { mergeReviewJson } = require('./review-json-three-way-merge');
const { carryNewerScoring } = require('./scoring-recency');
const { urlCanonicallyChanged } = require('./url-change-invariant');

/** Which side's version a path must end with: 'remote', 'ours' or null (both touched). */
function expectedSource(path, oursTouched, remoteTouched) {
  if (!oursTouched.has(path)) return 'remote';
  if (!remoteTouched.has(path)) return 'ours';
  return null;
}

/**
 * Pure planner. blobs: { head: Map, ours: Map, remote: Map } of path -> blob
 * oid (absent = file does not exist on that side). Returns the paths whose
 * HEAD state differs from their expected side, with the action to take.
 */
function planRepairs({ paths, oursTouched, remoteTouched, blobs }) {
  const out = [];
  for (const path of [...new Set(paths)].sort()) {
    const source = expectedSource(path, oursTouched, remoteTouched);
    if (!source) continue;
    const want = blobs[source].get(path) || null;
    const have = blobs.head.get(path) || null;
    if (want === have) continue;
    out.push({ path, source, action: want ? 'restore' : 'delete' });
  }
  return out;
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function changedPaths(a, b) {
  return new Set(git(['diff', '--no-renames', '--no-ext-diff', '--name-only', '-z', a, b]).split('\0').filter(Boolean));
}

function blobsAt(ref, paths) {
  const map = new Map();
  for (let i = 0; i < paths.length; i += 500) {
    const chunk = paths.slice(i, i + 500);
    const raw = git(['ls-tree', '-r', '-z', ref, '--', ...chunk]);
    for (const rec of raw.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const [, type, oid] = rec.slice(0, tab).split(' ');
      if (type === 'blob') map.set(rec.slice(tab + 1), oid);
    }
  }
  return map;
}

const readBlob = (oid) => git(['cat-file', 'blob', oid]);
const parseObject = (text) => {
  try { const v = JSON.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
};

/** Map of new path -> old path for every rename git sees from a to b. */
function renamesBetween(a, b) {
  const rec = git(['diff', '-M', '--no-ext-diff', '--diff-filter=R', '--name-status', '-z', a, b]).split('\0');
  const map = new Map();
  for (let i = 0; i + 2 < rec.length; i += 3) map.set(rec[i + 2], rec[i + 1]);
  return map;
}

/**
 * Files the rename collision left with conflict markers, with the content each
 * should have. blobs: { head, ours, remote, base } of path -> oid; renames:
 * new path -> old path on the remote. A bad file whose cause is not proven to be
 * this collision is not returned.
 */
function planBrokenJson({ paths, blobs, renames, read = readBlob }) {
  const out = [];
  for (const path of [...new Set(paths)].sort()) {
    const theirs = blobs.remote.get(path);
    const have = blobs.head.get(path);
    const from = renames.get(path);
    if (!path.endsWith('.json') || !from || !theirs || !have || have === theirs || blobs.ours.get(path) !== theirs) continue;
    const headText = read(have);
    if (parseObject(headText) || !/^<{7,} /m.test(headText)) continue;
    const upstream = parseObject(read(theirs));
    if (!upstream) continue;
    const oursOid = blobs.ours.get(from);
    const baseOid = blobs.base.get(from);
    // We deleted the old path, or never changed it: nothing of ours to carry.
    if (!oursOid || oursOid === baseOid) { out.push({ path, from, content: read(theirs), carried: false }); continue; }
    const base = baseOid ? parseObject(read(baseOid)) : null;
    const workflow = parseObject(read(oursOid));
    if (!base || !workflow) continue;
    // git pairs look-alikes: only the same article may lend its edits, and a
    // changed URL would dodge the ownership check that ran before this. Locked
    // records were protected before the push loop, so never re-merge one here.
    if ([base, workflow].some((d) => !d.url || !upstream.url || urlCanonicallyChanged(d.url, upstream.url))) continue;
    if (upstream._locked || workflow._locked) continue;
    const { merged } = mergeReviewJson(base, upstream, workflow, { tie: 'upstream' });
    carryNewerScoring(merged, upstream); // BRO-4770: the newest score wins whoever won the text
    carryNewerScoring(merged, workflow);
    out.push({ path, from, content: JSON.stringify(merged, null, 2) + '\n', carried: true });
  }
  return out;
}

function repairBrokenJson(ours, remote) {
  const base = git(['merge-base', ours, remote]).trim();
  const paths = [...changedPaths(remote, 'HEAD')].filter((p) => p.endsWith('.json'));
  const renames = paths.length ? renamesBetween(base, remote) : new Map();
  const wanted = paths.filter((p) => renames.has(p));
  const all = [...new Set([...wanted, ...wanted.map((p) => renames.get(p))])];
  const blobs = Object.fromEntries(Object.entries({ head: 'HEAD', ours, remote, base }).map(([k, ref]) => [k, blobsAt(ref, all)]));
  const plan = planBrokenJson({ paths: wanted, blobs, renames });
  for (const r of plan) {
    git(['checkout', remote, '--', r.path]);
    require('./review-write-guard').writeReviewFileAtomic(r.path, r.content); // lazy: heavy module, rare path
    git(['add', '--sparse', '--', r.path]);
    console.log(`  rename-crosswire: rebuilt ${r.path} (renamed from ${r.from} upstream${r.carried ? '; kept our edits to it' : ''})`);
  }
  console.log(`REPAIRED=${plan.length}`);
  return 0;
}

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base' || a === '--ours' || a === '--remote') o[a.slice(2)] = argv[++i];
    else if (a === '--broken-json') o.brokenJson = true;
    else o._.push(a);
  }
  return o;
}

function main(argv) {
  const o = parseArgs(argv);
  const cmd = o._[0];
  const cmdOk = o.brokenJson ? cmd === 'repair' : !!o.base && ['side', 'repair'].includes(cmd);
  if (!cmdOk || !o.ours || !o.remote) {
    console.error('usage: rename-crosswire.js side <path>|repair --base B --ours O --remote R, or repair --broken-json --ours O --remote R');
    return 2;
  }
  process.chdir(git(['rev-parse', '--show-toplevel']).trim());
  if (o.brokenJson) return repairBrokenJson(o.ours, o.remote);
  const oursTouched = changedPaths(o.base, o.ours);
  const remoteTouched = changedPaths(o.base, o.remote);
  if (cmd === 'side') {
    const s = expectedSource(o._[1], oursTouched, remoteTouched);
    console.log(s || 'both');
    return 0;
  }
  const paths = [...new Set([...changedPaths(o.remote, 'HEAD'), ...changedPaths(o.ours, 'HEAD')])];
  if (paths.length === 0) { console.log('REPAIRED=0'); return 0; }
  const blobs = { head: blobsAt('HEAD', paths), ours: blobsAt(o.ours, paths), remote: blobsAt(o.remote, paths) };
  const plan = planRepairs({ paths, oursTouched, remoteTouched, blobs });
  for (const r of plan) {
    const ref = r.source === 'ours' ? o.ours : o.remote;
    if (r.action === 'restore') git(['checkout', ref, '--', r.path]);
    else {
      git(['rm', '-q', '-f', '--cached', '--ignore-unmatch', '--', r.path]);
      try { fs.unlinkSync(r.path); } catch { /* already gone */ }
    }
    console.log(`  rename-crosswire: ${r.action} ${r.path} to the ${r.source === 'ours' ? "our run's" : "remote's"} version (git paired it with an unrelated file)`);
  }
  console.log(`REPAIRED=${plan.length}`);
  return 0;
}

module.exports = { expectedSource, planRepairs, planBrokenJson };

if (require.main === module) {
  let code = 0;
  try { code = main(process.argv.slice(2)); } catch (e) {
    console.log(`::warning::rename-crosswire: skipped (${String(e.message || e).split('\n')[0]})`);
    console.log('REPAIRED=0');
  }
  process.exit(code);
}
