#!/usr/bin/env node
'use strict';
// BRO-9137: "Bundle Size Check is red on main" was filed 3 times (BRO-7830,
// BRO-8416, BRO-9120): each time a landed PR pushed a page over the cap, and
// the only measurement ran AFTER the merge (check-performance.yml, push: main).
// land.yml now measures before landing, but only when the diff can change the
// bundle. This is the one path list for both: check-performance.yml's
// `paths:` must equal it (tests/unit/bundle-size-preland-guard.test.mjs).
const { execFileSync } = require('child_process');

const BUNDLE_RELEVANT_PATTERNS = [
  /^src\//,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^next\.config\./,
  /^tailwind\.config\./,
];
// check-performance.yml `paths:` globs that correspond 1:1 to the patterns above.
const WORKFLOW_PATH_GLOBS = ['src/**', 'package.json', 'package-lock.json', 'next.config.*', 'tailwind.config.*'];

function touchesBundle(files) {
  return files.some((f) => BUNDLE_RELEVANT_PATTERNS.some((re) => re.test(f)));
}

if (require.main === module) {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : null; };
  const base = arg('--base'), head = arg('--head') || 'HEAD';
  if (!base) { console.error('usage: bundle-size-relevant-paths.js --base <sha> [--head <sha>]'); process.exit(2); }
  let relevant = true; // fail toward measuring
  try {
    const out = execFileSync('git', ['diff', '--name-only', `${base}...${head}`], { encoding: 'utf8' });
    relevant = touchesBundle(out.split('\n').filter(Boolean));
  } catch (e) { console.error(`could not diff ${base}...${head}: ${e.message}; measuring anyway`); }
  console.log(`relevant=${relevant}`);
}

module.exports = { touchesBundle, BUNDLE_RELEVANT_PATTERNS, WORKFLOW_PATH_GLOBS };
