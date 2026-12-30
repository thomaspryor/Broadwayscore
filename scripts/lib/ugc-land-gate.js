'use strict';
// ugc-land-gate.js (BRO-10315) — pure helpers for land.yml's `ugc-local` job.
//
// test-ugc.yml runs the UGC browser suites only AFTER a change is on main, so
// "UGC tests are red on main" was filed again and again (stale pictures after an
// approved screen change, a build out of memory, a racing spec). `ugc-local`
// runs the same suites on the tree being landed. Which specs it runs comes from
// test-ugc.yml itself, so a spec added there is covered here with no edit.
//
// usage:
//   git diff --name-only BASE...HEAD | node scripts/lib/ugc-land-gate.js relevant   -> relevant=true|false
//   node scripts/lib/ugc-land-gate.js specs <suite> [test-ugc.yml]                  -> space-separated specs
const fs = require('fs');

const WORKFLOW = '.github/workflows/test-ugc.yml';
// matrix suite -> test-ugc.yml job
const SUITES = { visual: 'ugc-tests', 'signed-in': 'ugc-signed-in-tests' };
// The gate's own harness: a change to it must exercise it.
const HARNESS = ['.github/workflows/land.yml', 'scripts/lib/land-ugc-local.sh', 'scripts/lib/ugc-land-gate.js', 'scripts/lib/land-e2e-local.sh'];

/** The `on.push.paths` list of test-ugc.yml. */
function triggerPaths(yml) {
  const m = /\n {4}paths:\n((?: {6}- .*\n)+)/.exec(yml);
  if (!m) throw new Error('test-ugc.yml has no on.push.paths list; update scripts/lib/ugc-land-gate.js');
  return m[1].trim().split('\n').map((l) => l.trim().replace(/^- /, '').replace(/^['"]|['"]$/g, ''));
}

/** Can this diff change what the UGC suites see? Same paths that trigger them on main. */
function relevant(files, yml) {
  const paths = triggerPaths(yml);
  return files.some((f) => HARNESS.includes(f) || paths.some((p) => (p.endsWith('/**') ? f.startsWith(p.slice(0, -2)) : f === p)));
}

/** Job ids of test-ugc.yml with the text of each. */
function jobBlocks(yml) {
  const body = yml.slice(yml.indexOf('\njobs:\n') + 7);
  const out = {};
  let id = null;
  for (const line of body.split('\n')) {
    const m = /^ {2}([a-z0-9_-]+):\s*$/i.exec(line);
    if (m) { id = m[1]; out[id] = ''; } else if (id) out[id] += `${line}\n`;
  }
  return out;
}

/** Spec paths a test-ugc.yml job hands to `playwright test`. Comment lines do not count. */
function jobSpecs(block) {
  return [...block.matchAll(/^[ \t]+(?:npx playwright test\b.*[ \t])?(tests\/e2e\/[\w.-]+\.spec\.ts)(?=[ \t]|\\|$)/gm)].map((m) => m[1]);
}

function suiteSpecs(suite, yml) {
  const job = SUITES[suite];
  const specs = job ? jobSpecs(jobBlocks(yml)[job] || '') : [];
  // Never an empty list: land-e2e-local.sh would fall back to its smoke specs.
  if (specs.length === 0) throw new Error(`no specs found for UGC suite '${suite}' (job ${job}) in test-ugc.yml`);
  return specs;
}

function main(argv = process.argv.slice(2)) {
  const [cmd, suite, file = WORKFLOW] = argv;
  if (cmd === 'relevant') {
    const files = fs.readFileSync(0, 'utf8').split('\n').filter(Boolean);
    console.log(`relevant=${relevant(files, fs.readFileSync(WORKFLOW, 'utf8'))}`);
    return 0;
  }
  if (cmd === 'specs') { console.log(suiteSpecs(suite, fs.readFileSync(file, 'utf8')).join(' ')); return 0; }
  console.error('usage: ugc-land-gate.js relevant | specs <visual|signed-in> [test-ugc.yml]');
  return 2;
}

module.exports = { SUITES, triggerPaths, relevant, jobBlocks, jobSpecs, suiteSpecs };
if (require.main === module) process.exitCode = main();
