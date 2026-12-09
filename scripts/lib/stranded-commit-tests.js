/**
 * stranded-commit-tests.js (BRO-2781)
 *
 * PURE. Maps the paths a commit changed to the tests that must pass before the
 * commit is pushed. Used by scripts/verify-stranded-commit.js, which the crown
 * loop runs on an unrecognised unpushed commit instead of just reading its diff:
 * a stranded commit is stranded because something did not finish, so its own
 * verification may never have run (a 502-char workflow line turned main red).
 *
 * Mapping, most specific first:
 *   - a changed test file runs itself
 *   - .github/workflows/**  -> every tests/unit/workflow-*.test.mjs
 *   - scripts/lib/NAME.js   -> scripts/lib/NAME.test.{js,mjs,cjs}, tests/unit/NAME*.test.{mjs,js}
 *   - scripts/NAME.js       -> scripts/NAME.test.{js,mjs,cjs}, tests/unit/NAME*.test.{mjs,js}
 * Anything else that is code (src/, scripts/, .claude/hooks/, supabase/, package.json)
 * and has no mapped test is returned in `unmapped`: the caller must not treat
 * "no failures" as "verified" for those.
 */
'use strict';

const path = require('path');

const TEST_RE = /\.test\.(?:mjs|js|cjs)$/;
const CODE_RE = /^(?:src\/|tests\/|scripts\/|\.claude\/hooks\/|supabase\/|\.github\/workflows\/|package\.json$|next\.config\.js$|tsconfig\.json$)/;
// Live-world probes (RECHECK-AFTER / acceptance): red by design, kept out of the unit batch (unit-test-collection.js).
const PROBE_RE = /^scripts\/(?:_skip-|verify-)[^/]*\.test\./;
const DATA_ONLY_RE = /^(?:data\/|public\/data\/|cloud-memory\/|memory\/|docs\/)/;

/**
 * @param {string[]} changed repo-relative paths the commit touches
 * @param {{ listDir: (dir:string)=>string[], exists: (p:string)=>boolean }} fsx injectable for tests
 * @returns {{ tests: string[], unmapped: string[] }}
 */
function testsForPaths(changed, fsx) {
  const tests = new Set();
  const unmapped = [];
  for (const p of changed) {
    if (DATA_ONLY_RE.test(p) || !CODE_RE.test(p)) continue;
    let mapped = false;
    if (TEST_RE.test(p)) {
      if (fsx.exists(p) && !PROBE_RE.test(p)) tests.add(p);
      continue; // a deleted test maps to nothing and is not "unmapped code"
    }
    if (p.startsWith('.github/workflows/')) {
      for (const f of fsx.listDir('tests/unit')) if (/^workflow-.*\.test\.mjs$/.test(f)) { tests.add(`tests/unit/${f}`); mapped = true; }
    } else if (/^scripts\/(?:lib\/)?[^/]+\.(?:js|mjs|cjs)$/.test(p)) {
      const dir = path.posix.dirname(p);
      const name = path.posix.basename(p).replace(/\.(?:js|mjs|cjs)$/, '');
      for (const ext of ['js', 'mjs', 'cjs']) {
        const t = `${dir}/${name}.test.${ext}`;
        if (fsx.exists(t) && !PROBE_RE.test(t)) { tests.add(t); mapped = true; }
      }
      for (const f of fsx.listDir('tests/unit')) {
        if (TEST_RE.test(f) && (f.startsWith(`${name}.`) || f.startsWith(`${name}-`))) { tests.add(`tests/unit/${f}`); mapped = true; }
      }
    }
    if (!mapped) unmapped.push(p);
  }
  return { tests: [...tests].sort(), unmapped };
}

module.exports = { testsForPaths, TEST_RE };
