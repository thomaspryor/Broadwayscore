#!/usr/bin/env node
'use strict';
/**
 * reap-idle-tmp-clones.js (BRO-9627): when the Mac is short of disk, remove big
 * git clones in /private/tmp that hold nothing but copies.
 *
 * reap-stale-tmp.js waits 24h, as a quiet clone may belong to an open session.
 * On 2026-12-30 a killed job left five 3.3GB
 * review-texts clones in one folder and app tests were refused all day.
 *
 * gc-merged-worktrees.sh runs this after its cache tiers, only while free space
 * is still under the headroom floor. A clone goes when ALL hold:
 *   - its top-level folder is ours, not a protected, lock, hook-state or
 *     session-UUID name, has nothing open under it, and nothing in it changed
 *     for 3h (headless jobs are killed at 2h);
 *   - it takes 200MB or more;
 *   - isRecreatable(): the 24h rule's own test (isDisposableClone: nothing
 *     unsaved, every commit on GitHub via the local repo it came from) or a
 *     network clone nobody ever used, and no hooks, notes or nested repos;
 *   - no other clone borrows its objects (isBorrowed).
 *     A used network clone waits its 24h.
 * Only the clone's own folder goes; loose files beside it stay, and the parent
 * keeps its timestamps so the other clones in it do not read as just touched.
 * Biggest first, stopping at the floor. Everything is re-checked per delete.
 *
 * CLI: reap-idle-tmp-clones.js --floor-gb=N [--dry-run]
 * Last line: TMP-CLONES removed=<n> freed_kb=<n, du size: hardlinked objects count> free=<a> -> <b>GiB
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const S = require('./reap-stale-tmp.js');
const { openPathSnapshot } = require('./reap-temp-checkouts.js');
const { freeGb } = require('../check-mac-disk-free.js');

const IDLE_H = S.SHORT_AGE_H;
const MIN_KB = 200 * 1024;
const WALK = 3 * S.WALK_LIMIT; // a folder of clones, as in decideEntry

const readdir = (p) => { try { return fs.readdirSync(p); } catch { return []; } }; // sizing and listing only
const size = (p) => { try { return fs.statSync(p).size; } catch { return 0; } };

/** Would deleting this checkout lose nothing? Any doubt or git error = false. */
function isRecreatable(repo, root) {
  try {
    const hooks = path.join(repo, '.git', 'hooks');
    if (fs.existsSync(hooks) && fs.readdirSync(hooks).some((h) => !h.endsWith('.sample'))) return false;
    if (S.findGitRepos(repo).length !== 1) return false;
    // Notes and other refs outside branches and tags are nobody else's copy.
    if (S.git(repo, ['for-each-ref', '--format=%(refname)']).split('\n').some((r) => r && !/^refs\/(heads|tags|remotes)\//.test(r))) return false;
    return S.isUnusedNoCheckoutClone(repo) || S.isDisposableClone(repo, root);
  } catch { return false; }
}

function duKb(p) {
  try { return Number(execFileSync('du', ['-sk', p], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\s/)[0]) || 0; } catch { return 0; }
}

/** Big checkouts inside idle, unopened entries of ours. Not yet checked for local work. */
function findCandidates(root, { cutoff, openNames, minKb = MIN_KB, uid = process.getuid() }) {
  const out = [];
  for (const name of readdir(root)) {
    if (S.isProtectedName(name) || openNames.has(name)) continue;
    const entry = path.join(root, name);
    let st;
    try { st = fs.lstatSync(entry); } catch { continue; }
    if (!st.isDirectory() || st.uid !== uid || st.mtimeMs > cutoff) continue;
    if (S.ageTierH(name, true, entry) >= S.LONG_AGE_H) continue;
    // A clone inside another checkout is that checkout's data (data/review-texts).
    const all = S.findGitRepos(entry);
    const repos = all.filter((r) => !all.some((o) => r.startsWith(o + path.sep)));
    if (!repos.length) continue;
    const acc = { bytes: 0 };
    if (S.walkAge(entry, cutoff, WALK, acc) !== 'idle') continue;
    // The walk skips .git/objects; add the packs so small fixtures cost no du.
    for (const r of repos) { const d = path.join(r, '.git', 'objects', 'pack'); for (const f of readdir(d)) acc.bytes += size(path.join(d, f)); }
    if (acc.bytes < minKb * 1024) continue;
    for (const repo of repos) { const kb = duKb(repo); if (kb >= minKb) out.push({ name, entry, repo, kb }); }
  }
  return out.sort((a, b) => b.kb - a.kb);
}

function run({ root = S.DEFAULT_ROOT, floorGb, dryRun = false, now = Date.now(), minKb, budgetMs = 15 * 60000,
  free = () => freeGb(root), snapshotFn = openPathSnapshot, log = console.log } = {}) {
  const res = { removed: 0, freedKb: 0, kept: [] };
  if (process.env.TMP_REAP_DISABLED === '1' || !(floorGb > 0) || !fs.existsSync(root)) return res;
  const real = fs.realpathSync(root);
  const cutoff = now - IDLE_H * 3600e3;
  const before = free();
  const openNow = () => S.openTopNames(snapshotFn({ excludePid: process.pid }), real);
  const openNames = before < floorGb ? openNow() : null;
  if (before < floorGb && !openNames) log('WARN  tmp clones: lsof failed, keeping everything this run');
  const started = Date.now();
  const enough = () => !((dryRun ? before + res.freedKb / 1048576 : free()) < floorGb); // an unreadable disk stops too
  for (const c of openNames ? findCandidates(real, { cutoff, openNames, minKb }) : []) {
    if (enough() || Date.now() - started > budgetMs) break;
    const gb = `${(c.kb / 1048576).toFixed(1)}GB`;
    const borrowed = () => S.isBorrowed(c.repo, S.borrowedStores(real));
    if (!isRecreatable(c.repo, real) || (dryRun && borrowed())) { res.kept.push(c.repo); log(`KEEP  tmp clone ${c.repo} (${gb}) — holds something that is not just a copy`); continue; }
    if (dryRun) { res.removed++; res.freedKb += c.kb; log(`WOULD-REMOVE  tmp clone ${c.repo} (${gb})`); continue; }
    // The checks above take seconds to minutes: look again right before deleting.
    // The walk takes longer than lsof, so lsof goes last.
    const idle = S.walkAge(c.entry, cutoff, WALK) === 'idle';
    const fresh = idle && !borrowed() ? openNow() : null;
    if (!fresh || fresh.has(c.name)) { res.kept.push(c.repo); log(`KEEP  tmp clone ${c.repo} (${gb}) — opened, touched or borrowed from since the scan`); continue; }
    const parent = path.dirname(c.repo);
    let times = null;
    try {
      times = fs.statSync(parent);
      fs.rmSync(c.repo, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      res.removed++; res.freedKb += c.kb;
      log(`REMOVE  tmp clone ${c.repo} (${gb}) — idle >${IDLE_H}h, every commit is kept elsewhere`);
    } catch (e) { log(`WARN  tmp clone ${c.repo}: ${e.message}`); }
    if (times && parent !== real) try { fs.utimesSync(parent, times.atime, times.mtime); } catch { /* parent gone */ }
  }
  log(`TMP-CLONES${dryRun ? ' (dry-run)' : ''} removed=${res.removed} freed_kb=${res.freedKb} free=${before.toFixed(1)} -> ${free().toFixed(1)}GiB`);
  return res;
}

module.exports = { run, isRecreatable, findCandidates };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const f = argv.find((a) => a.startsWith('--floor-gb='));
  const floorGb = f ? Number(f.slice(11)) : NaN;
  if (!(floorGb > 0) || argv.some((a) => a !== f && a !== '--dry-run')) {
    console.error('usage: reap-idle-tmp-clones.js --floor-gb=N [--dry-run]');
    process.exitCode = 2;
  } else run({ floorGb, dryRun: argv.includes('--dry-run') });
}
