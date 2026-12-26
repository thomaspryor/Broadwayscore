// LIVE-DATA-LANE: requires send-morning-digest.js and the autonomous-* scripts, which read data/city-hubs.json at load. Runs in check-corpus-drift.yml (BRO-7101).
// BRO-9102: a module that a test imports must not load .env into process.env at
// require time. send-morning-digest.js did, so on the Mac (which has a real .env)
// every test that imported it inherited APPROVAL_HMAC_SECRET and rendered signed
// answer buttons, while CI (no .env) stayed green. Two digest tests were red on
// main for days and blocked the Mac landing script's post-merge test floor.
//
// Guard 1 (static, ratchet): no script imported by a *.test.* file may run a
// .env loader at column 0 (top-level, unguarded). Wrap it in
// `if (require.main === module) { ... }` instead. BASELINE lists the offenders
// that existed when this guard landed (their tests pass on the Mac); it may only
// shrink.
// Guard 2 (runtime): requiring the modules fixed here never stats or reads a .env file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Column-0 loader: the inline preamble loop, or a bare/required loadEnv() call.
const LOADER = /^(for \(const envPath of|(require\(['"][./]*(lib\/)?load-env(\.js)?['"]\)\.)?loadEnv\(|loadDotEnv\()/m;

const BASELINE = new Set([
  'scripts/linear-import-corpus.js',
  'scripts/linear-brain.js',
  'scripts/analyze-traffic-sources.js',
  'scripts/opening-night-monitor-launch.js',
  'scripts/classify-non-reviews.js',
  'scripts/linear-next.js',
  'scripts/posthog-friction-analyzer.js',
  'scripts/backfill-unknown-critics.js',
  'scripts/backfill-cast-web.js',
  'scripts/linear-drain-parked.js',
]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(c?js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

export function importTimeEnvLoadersImportedByTests(root = ROOT) {
  const files = [...walk(path.join(root, 'scripts')), ...walk(path.join(root, 'tests'))];
  const loaders = new Set(files
    .filter((f) => !/\.test\./.test(f) && LOADER.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(root, f)));
  const hits = new Map();
  for (const t of files.filter((f) => /\.test\.(c?js|mjs)$/.test(f))) {
    const src = fs.readFileSync(t, 'utf8');
    for (const m of src.matchAll(/(?:require\(|from |import\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      let target = path.resolve(path.dirname(t), m[1]);
      if (!/\.(c?js|mjs)$/.test(target)) target += '.js';
      const rel = path.relative(root, target);
      if (loaders.has(rel)) {
        if (!hits.has(rel)) hits.set(rel, []);
        hits.get(rel).push(path.relative(root, t));
      }
    }
  }
  return hits;
}

test('LOADER spots an unguarded .env preamble and ignores a guarded one', () => {
  assert.match("const x = 1;\nfor (const envPath of [a, b]) {\n}\n", LOADER);
  assert.match("require('./lib/load-env').loadEnv();\n", LOADER);
  assert.match("function loadDotEnv() {}\nloadDotEnv();\n", LOADER);
  assert.doesNotMatch("if (require.main === module) {\n  for (const envPath of [a, b]) {\n  }\n}\n", LOADER);
  assert.doesNotMatch("if (require.main === module) require('./lib/load-env').loadEnv();\n", LOADER);
});

test('no new test-imported module loads .env at require time (BRO-9102 ratchet)', () => {
  const hits = importTimeEnvLoadersImportedByTests();
  const fresh = [...hits.keys()].filter((f) => !BASELINE.has(f));
  assert.deepEqual(fresh, [], `these modules load .env on require and are imported by tests (${fresh.map((f) => `${f} <- ${hits.get(f)[0]}`).join('; ')}); guard the loader with if (require.main === module)`);
  const stale = [...BASELINE].filter((f) => !hits.has(f));
  assert.deepEqual(stale, [], `fixed or no longer test-imported; remove from BASELINE: ${stale.join(', ')}`);
});

// Runs the same in CI (no .env) as on the Mac: any attempt to stat or read a .env file while the
// module loads fails the test, so a reverted guard is caught without a real secrets file.
test('requiring the BRO-9102 modules never touches a .env file', () => {
  const touched = [];
  const isEnv = (p) => typeof p === 'string' && path.basename(p) === '.env';
  const origExists = fs.existsSync;
  const origRead = fs.readFileSync;
  fs.existsSync = function (p, ...rest) { if (isEnv(p)) touched.push(p); return origExists.call(this, p, ...rest); };
  fs.readFileSync = function (p, ...rest) { if (isEnv(p)) touched.push(p); return origRead.call(this, p, ...rest); };
  try {
    for (const m of ['send-morning-digest.js', 'autonomous-triage.js', 'autonomous-run.js', 'autonomous-shadow-run.js', 'enrich-card-acceptance.js']) {
      const file = path.join(ROOT, 'scripts', m);
      delete require.cache[require.resolve(file)];
      require(file);
      assert.deepEqual(touched, [], `${m} read .env on require: ${touched.join(', ')}`);
    }
  } finally {
    fs.existsSync = origExists;
    fs.readFileSync = origRead;
  }
});
