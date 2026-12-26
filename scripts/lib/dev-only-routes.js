'use strict';

/**
 * BRO-9787: dev-only routes (the "unusual show states" test page).
 *
 * - pageExtensionsFor(): next.config.js pageExtensions. `page.dev.tsx` files
 *   are routes only under `next dev`; any other NODE_ENV (production build,
 *   test, unset) leaves them out, so they never reach a deploy.
 * - findDevOnlyLeaks(): scans a built .next for any trace of them (route in a
 *   manifest, fixture marker in a server or browser chunk, fixture file traced
 *   into a function).
 *
 * CLI (postbuild, after every `npm run build`): fails the build on a leak.
 *   node scripts/lib/dev-only-routes.js [--next-dir=.next] [--require-build]
 *   --require-build: a missing or empty build fails instead of passing.
 *   Kill switch (warn instead of fail): DEV_ONLY_ROUTES_CHECK_ADVISORY=1
 */

const fs = require('fs');
const path = require('path');

const BASE_EXTENSIONS = ['tsx', 'ts', 'jsx', 'js'];
const DEV_ONLY_EXTENSIONS = ['dev.tsx', 'dev.ts'];

/** Must match DEV_SHOW_STATES_MARKER in src/lib/dev-show-states/states.ts. */
const DEV_SHOW_STATES_MARKER = '__DEV_SHOW_STATES_FIXTURE__';
/** Fixture source folder that must never be traced into a deployed function. */
const DEV_FIXTURE_DIR = 'src/lib/dev-show-states/';
/** Route paths that must never appear in a production build. */
const DEV_ONLY_ROUTES = ['/dev/show-states'];

function pageExtensionsFor(nodeEnv) {
  return nodeEnv === 'development' ? [...DEV_ONLY_EXTENSIONS, ...BASE_EXTENSIONS] : [...BASE_EXTENSIONS];
}

const MANIFESTS = [
  'app-path-routes-manifest.json',
  'routes-manifest.json',
  'prerender-manifest.json',
  path.join('server', 'app-paths-manifest.json'),
];

function walkExt(dir, ext, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkExt(p, ext, out);
    else if (e.name.endsWith(ext)) out.push(p);
  }
  return out;
}
const walkJs = (dir, out) => walkExt(dir, '.js', out);

/**
 * @param {string} nextDir  path to a built .next directory
 * @returns {{ checkedFiles: number, leaks: string[] }}
 */
function findDevOnlyLeaks(nextDir) {
  const leaks = [];
  for (const rel of MANIFESTS) {
    const f = path.join(nextDir, rel);
    if (!fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    for (const route of DEV_ONLY_ROUTES) {
      if (text.includes(route)) leaks.push(`${rel} lists dev-only route ${route}`);
    }
  }
  for (const route of DEV_ONLY_ROUTES) {
    const dir = path.join(nextDir, 'server', 'app', ...route.split('/').filter(Boolean));
    if (fs.existsSync(dir)) leaks.push(`server/app${route} exists`);
  }
  // Traced function files (.nft.json): the fixture source must not ship inside a serverless function either.
  for (const f of walkExt(path.join(nextDir, 'server'), '.nft.json', [])) {
    if (fs.readFileSync(f, 'utf8').includes(DEV_FIXTURE_DIR)) {
      leaks.push(`${path.relative(nextDir, f)} traces ${DEV_FIXTURE_DIR} into a deployed function`);
    }
  }
  const files = [...walkJs(path.join(nextDir, 'server'), []), ...walkJs(path.join(nextDir, 'static'), [])];
  for (const f of files) {
    if (fs.readFileSync(f, 'utf8').includes(DEV_SHOW_STATES_MARKER)) {
      leaks.push(`${path.relative(nextDir, f)} contains the dev show-states fixtures`);
    }
  }
  return { checkedFiles: files.length, leaks };
}

module.exports = {
  BASE_EXTENSIONS,
  DEV_ONLY_EXTENSIONS,
  DEV_SHOW_STATES_MARKER,
  DEV_ONLY_ROUTES,
  DEV_FIXTURE_DIR,
  pageExtensionsFor,
  findDevOnlyLeaks,
};

function main() {
  const arg = process.argv.find(a => a.startsWith('--next-dir='));
  const nextDir = path.resolve(arg ? arg.slice('--next-dir='.length) : '.next');

  // --require-build (postbuild): a missing or empty build is a failure, never a silent OK.
  const requireBuild = process.argv.includes('--require-build');
  if (!fs.existsSync(nextDir)) {
    if (requireBuild) {
      console.error(`[check-dev-only-routes] FAIL: no build at ${nextDir} to check`);
      process.exitCode = 1; return;
    }
    console.log(`[check-dev-only-routes] no build at ${nextDir}; nothing to check`);
    process.exitCode = 0; return;
  }

  const { checkedFiles, leaks } = findDevOnlyLeaks(nextDir);
  if (requireBuild && checkedFiles === 0) {
    console.error(`[check-dev-only-routes] FAIL: found no built JS under ${nextDir}/server or /static; the check scanned nothing`);
    process.exitCode = 1; return;
  }
  if (leaks.length && process.env.DEV_ONLY_ROUTES_CHECK_ADVISORY === '1') {
    console.warn('[check-dev-only-routes] WARN (advisory, DEV_ONLY_ROUTES_CHECK_ADVISORY=1): dev-only test pages reached the build:');
    for (const l of leaks) console.warn(`  - ${l}`);
    process.exitCode = 0; return;
  }
  if (leaks.length) {
    console.error('[check-dev-only-routes] FAIL: dev-only test pages reached the production build (BRO-9787):');
    for (const l of leaks) console.error(`  - ${l}`);
    console.error('Dev-only routes must be page.dev.tsx files and fixtures must load only inside a NODE_ENV === "development" branch.');
    process.exitCode = 1; return;
  }
  console.log(`[check-dev-only-routes] OK: no dev-only routes or fixtures in ${checkedFiles} built JS files`);
}

if (require.main === module) main();
