#!/usr/bin/env node
'use strict';

/**
 * BRO-9787: fail a production build that contains a dev-only route.
 *
 * Runs as postbuild after `npm run build` (so before any deploy uses the
 * output). Exit 1 if /dev/show-states or its made-up show fixtures appear
 * anywhere in .next; exit 0 otherwise (also when no .next exists).
 *
 * Usage: node scripts/check-dev-only-routes.js [--next-dir=.next] [--require-build]
 * Kill switch (warn instead of fail): DEV_ONLY_ROUTES_CHECK_ADVISORY=1
 */

const path = require('path');
const fs = require('fs');
const { findDevOnlyLeaks } = require('./lib/dev-only-routes');

const arg = process.argv.find(a => a.startsWith('--next-dir='));
const nextDir = path.resolve(arg ? arg.slice('--next-dir='.length) : '.next');

// --require-build (postbuild): a missing or empty build is a failure, never a silent OK.
const requireBuild = process.argv.includes('--require-build');
if (!fs.existsSync(nextDir)) {
  if (requireBuild) {
    console.error(`[check-dev-only-routes] FAIL: no build at ${nextDir} to check`);
    process.exit(1);
  }
  console.log(`[check-dev-only-routes] no build at ${nextDir}; nothing to check`);
  process.exit(0);
}

const { checkedFiles, leaks } = findDevOnlyLeaks(nextDir);
if (requireBuild && checkedFiles === 0) {
  console.error(`[check-dev-only-routes] FAIL: found no built JS under ${nextDir}/server or /static; the check scanned nothing`);
  process.exit(1);
}
if (leaks.length && process.env.DEV_ONLY_ROUTES_CHECK_ADVISORY === '1') {
  console.warn('[check-dev-only-routes] WARN (advisory, DEV_ONLY_ROUTES_CHECK_ADVISORY=1): dev-only test pages reached the build:');
  for (const l of leaks) console.warn(`  - ${l}`);
  process.exit(0);
}
if (leaks.length) {
  console.error('[check-dev-only-routes] FAIL: dev-only test pages reached the production build (BRO-9787):');
  for (const l of leaks) console.error(`  - ${l}`);
  console.error('Dev-only routes must be page.dev.tsx files and fixtures must load only inside a NODE_ENV === "development" branch.');
  process.exit(1);
}
console.log(`[check-dev-only-routes] OK: no dev-only routes or fixtures in ${checkedFiles} built JS files`);
