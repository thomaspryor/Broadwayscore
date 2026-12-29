'use strict';
/**
 * stage-public-audit.js: the way a script's mid-run checkpoint stages the
 * PUBLIC checkout (BRO-9564).
 *
 * rediscover-review-urls.js and verify-existing-reviews.js used to run
 * `git add -u .`. The only tracked public files they change are under data/audit/
 * and, for a moved review URL, its score sidecar in data/llm-scores/ (deleted by
 * url-change-invariant.js). Everything else that swept in was a by-product: the core-data copy
 * checkout-core-data lays over data/audience-reviews-lbo.json, and
 * package*.json after `npm install <pkg>`. Committing that copy moved
 * main's version of a file every other running job also holds as an
 * uncommitted overlay, so each of those jobs then hit an autostash conflict on
 * push (11 rows in 25 minutes on 2026-12-29).
 *
 * Tracked files only (`-u`), as before. Review texts live in the private
 * checkout and go through stage-review-texts.js.
 */
const { execFileSync, spawnSync } = require('child_process');

const PUBLIC_PATHS = ['data/audit', 'data/llm-scores'];

/**
 * Stage tracked changes (deletions included) under PUBLIC_PATHS.
 * @param {string} [repoDir]
 * @returns {boolean} true when the index now holds something to commit
 */
function stagePublicAudit(repoDir = process.cwd()) {
  // `git add -u` fails on a pathspec holding nothing tracked, so name only those that do.
  const paths = PUBLIC_PATHS.filter((p) => execFileSync('git', ['ls-files', '--', p], { cwd: repoDir, stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 }).length);
  if (!paths.length) return false;
  execFileSync('git', ['add', '-u', '--', ...paths], { cwd: repoDir, stdio: 'pipe' });
  const r = spawnSync('git', ['diff', '--staged', '--quiet', '--', ...paths], { cwd: repoDir, stdio: 'pipe' });
  if (r.status !== 0 && r.status !== 1) throw new Error(`git diff --staged failed: ${String(r.stderr || r.error || '').trim()}`);
  return r.status === 1;
}

module.exports = { stagePublicAudit };
