// Historical replays are optional in shallow/partial clones. A local commit
// alone is insufficient: its parent, trees and changed blobs must exist too.
import { execFileSync } from 'node:child_process';

export function readLocalGit(cwd, args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    timeout: 5000, maxBuffer: 16 * 1024 * 1024,
  });
}

export function hasLocalCommitDiff(cwd, sha, { paths = [], readPaths = [] } = {}) {
  const git = args => readLocalGit(cwd, args);
  try {
    const raw = git(['diff-tree', '-r', '--raw', '--no-abbrev', '--no-renames', '--no-commit-id', '-z', `${sha}^`, sha, '--', ...paths]);
    const records = raw.split('\0');
    const blobs = new Set();
    for (let i = 0; i < records.length - 1; i += 2) {
      const [, , before, after] = records[i].split(' ');
      for (const oid of [before, after]) {
        if (!/^[0-9a-f]{40,64}$/.test(oid)) return false;
        if (!/^0+$/.test(oid)) blobs.add(oid);
      }
    }
    // Some replays also read context files even when the commit did not change
    // them. An absent path is legitimate; a present path's missing blob is not.
    if (readPaths.length) {
      for (const ref of [`${sha}^`, sha]) {
        for (const row of git(['ls-tree', '-r', '-z', ref, '--', ...readPaths]).split('\0')) {
          const match = row.match(/^\d+ blob ([0-9a-f]+)\t/);
          if (match) blobs.add(match[1]);
        }
      }
    }
    for (const oid of blobs) git(['cat-file', '-e', oid]);
    return true;
  } catch {
    return false;
  }
}
