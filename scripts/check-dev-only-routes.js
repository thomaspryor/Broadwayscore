#!/usr/bin/env node
'use strict';

/**
 * BRO-9787: fail a production build that contains a dev-only route.
 *
 * Runs as postbuild after `npm run build` (so before any deploy uses the
 * output). Exit 1 if /dev/show-states or its made-up show fixtures appear
 * anywhere in .next; exit 0 otherwise (also when no .next exists).
 *
 * Usage: node scripts/check-dev-only-routes.js [--next-dir=.next]
 */

const path = require('path');
const fs = require('fs');
const { findDevOnlyLeaks } = require('./lib/dev-only-routes');

const arg = process.argv.find(a => a.startsWith('--next-dir='));
const nextDir = path.resolve(arg ? arg.slice('--next-dir='.length) : '.next');

if (!fs.existsSync(nextDir)) {
  console.log(`[check-dev-only-routes] no build at ${nextDir}; nothing to check`);
  process.exit(0);
}

const { checkedFiles, leaks } = findDevOnlyLeaks(nextDir);
if (leaks.length) {
  console.error('[check-dev-only-routes] FAIL: dev-only test pages reached the production build (BRO-9787):');
  for (const l of leaks) console.error(`  - ${l}`);
  console.error('Dev-only routes must be page.dev.tsx files and fixtures must load only inside a NODE_ENV === "development" branch.');
  process.exit(1);
}
console.log(`[check-dev-only-routes] OK: no dev-only routes or fixtures in ${checkedFiles} built JS files`);
