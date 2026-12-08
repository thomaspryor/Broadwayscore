// core-data-present.mjs — skip data-dependent tests cleanly when the private
// core data is absent from this checkout (BRO-8815).
//
// WHY: data/shows.json, data/reviews.json, data/commercial.json, ... are
// gitignored copies of the private broadway-scorecard-data repo. A bare git
// worktree (land floors, headless jobs, `git worktree add` without
// setup-local-data.sh) has none of them, and 58 scripts/lib tests failed there
// with ENOENT or empty-data assertions, burying real regressions in noise (a
// land skipped its post-merge floor over exactly this).
//
// Usage:
//   import { skipUnlessData } from './core-data-present.mjs';
//   test('uses real shows', { skip: skipUnlessData('data/shows.json') }, () => { ... });
//
// Under CI (process.env.CI set) this never skips: CI checks the private data
// out on purpose, so its absence there is a real failure that must stay red.

import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Only a genuinely missing path (ENOENT/ENOTDIR, incl. a dangling symlink) means
// "this checkout has no private data". An empty or unreadable file is a broken
// checkout, so it is reported present and the test runs and fails loudly.
function present(rel, root) {
  try {
    statSync(path.join(root, rel));
    return true;
  } catch (err) {
    return !(err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'));
  }
}

/**
 * @param {...string} relPaths repo-relative paths the test needs
 * @returns {string|false} a skip reason, or false when the test should run
 */
export function skipUnlessData(...relPaths) {
  return skipReasonFor(relPaths, { root: REPO_ROOT, env: process.env });
}

/** Pure core, exported for its own test. */
export function skipReasonFor(relPaths, { root, env }) {
  if (env && env.CI) return false;
  const missing = relPaths.filter((rel) => !present(rel, root));
  if (!missing.length) return false;
  return `private core data absent in this checkout (${missing.join(', ')}); run scripts/setup-local-data.sh`;
}

/** Files whose absence means "bare worktree" for the file-level gate (skip-file-unless-core-data.mjs, BRO-8824). */
export const CORE_DATA_FILES = ['data/shows.json', 'data/reviews.json', 'data/commercial.json'];

export function fileSkipReason({ root = REPO_ROOT, env = process.env } = {}) {
  return skipReasonFor(CORE_DATA_FILES, { root, env });
}
