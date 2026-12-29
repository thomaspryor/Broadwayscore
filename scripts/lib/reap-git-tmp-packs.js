#!/usr/bin/env node
'use strict';
/**
 * BRO-10266: remove half-written git packs. A fetch or repack that dies (disk
 * full, killed job) leaves .git/objects/pack/tmp_pack_* behind; git cannot
 * resume it and only `git prune` removes it, after two weeks. One held 4.5GB
 * of the Mac's last 32GB. A file goes only when it is a tmp_{pack,idx,rev}_*
 * plain file, unchanged for MIN_IDLE_H, and no process has it open (lsof
 * failure keeps everything). Never throws.
 * CLI: reap-git-tmp-packs.js [--dry-run] --repo <dir> [--repo <dir>]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { openPathSnapshot } = require('./reap-temp-checkouts.js');

const MIN_IDLE_H = 6;
const TMP_PACK_RE = /^tmp_(?:pack|idx|rev)_[A-Za-z0-9]+$/;

function packDir(repo) {
  // An inherited GIT_DIR would override -C and point the deletes at another repo.
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete env[k];
  const common = execFileSync('git', ['-C', repo, 'rev-parse', '--git-common-dir'],
    { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'], env }).trim();
  return fs.realpathSync(path.join(path.resolve(repo, common), 'objects', 'pack'));
}

function reapGitTmpPacks({ repos, dryRun = false, now = Date.now(), snapshotFn = openPathSnapshot, log = () => {} }) {
  const summary = { removed: 0, freedKb: 0 };
  for (const repo of repos) {
    try {
      const dir = packDir(repo);
      // null = gone, not a plain file, or written too recently.
      const idleStat = (p) => {
        try { const st = fs.lstatSync(p); return st.isFile() && now - st.mtimeMs > MIN_IDLE_H * 3600e3 ? st : null; } catch { return null; }
      };
      const idle = fs.readdirSync(dir).filter((n) => TMP_PACK_RE.test(n)).map((n) => path.join(dir, n)).filter(idleStat);
      if (!idle.length) continue;
      const open = snapshotFn({ excludePid: process.pid });
      if (open === null) { log('lsof failed; keeping every temp pack'); break; }
      for (const p of idle) {
        // Looked at again after lsof: a writer may have touched it meanwhile.
        const st = open.includes(p) ? null : idleStat(p);
        if (!st) continue;
        const kb = Math.ceil(st.size / 1024);
        if (!dryRun) fs.rmSync(p, { force: true });
        summary.removed++; summary.freedKb += kb;
        log(`${dryRun ? 'WOULD-REMOVE' : 'REMOVE'} ${p} (${Math.round(kb / 1024)}MB, idle >${MIN_IDLE_H}h)`);
      }
    } catch (e) { log(`${repo}: skipped (${e.message.split('\n')[0]})`); }
  }
  return summary;
}

module.exports = { reapGitTmpPacks, MIN_IDLE_H };

if (require.main === module) {
  const argv = process.argv.slice(2);
  require('./strict-cli-flags').enforceArgs(argv, { flags: ['--dry-run'], valueFlags: ['--repo'] },
    'usage: reap-git-tmp-packs.js [--dry-run] --repo <dir> [--repo <dir>]');
  const repos = argv.flatMap((a, i) => (a === '--repo' && argv[i + 1] ? [argv[i + 1]] : []));
  const dryRun = argv.includes('--dry-run');
  const s = reapGitTmpPacks({ repos, dryRun, log: (l) => console.log(`GIT-TMP-PACK ${l}`) });
  console.log(`GIT-TMP-PACK ${dryRun ? 'would_remove' : 'removed'}=${s.removed} freed=${Math.round(s.freedKb / 1024)}MB`);
}
