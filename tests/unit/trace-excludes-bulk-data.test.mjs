// BRO-8147: server routes that load scripts/lib (admin ingest -> review-normalization
// -> ... -> rebuild-all-reviews.js) reach modules with a static
// path.join(__dirname, '..', 'data'), so Next's file tracing (NFT) copies ALL of
// data/ into those functions. api/admin/ingest-review/detect reached 341MB, over
// Vercel's 250MB limit, and every production deploy failed from 2026-11-23 07:17Z.
//
// Class guard: every tracked data/ subdirectory is either excluded from function
// tracing in next.config.js or listed below as read by the site. A new pipeline
// directory then fails in its own landing instead of breaking prod deploys.
// BRO-10111: there is no size limit. The old 1MB one let weekly data commits push
// a folder over it and turn main red (aeo in BRO-9730, then precursors).
// Names come from `git ls-tree`, so this test never reads data/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { topLevelDataOffenders, unclassifiedDataDirs } = createRequire(import.meta.url)('../../scripts/lib/trace-exclude-rules.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Read the excludes from next.config.js source: require()-ing it runs
// writeSiteImageVersions(), which reads untracked data and makes this a live-data test.
function tracingExcludes() {
  const src = fs.readFileSync(path.join(ROOT, 'next.config.js'), 'utf8');
  const start = src.indexOf('outputFileTracingExcludes');
  assert.ok(start >= 0, 'outputFileTracingExcludes missing from next.config.js');
  const block = src.slice(start, src.indexOf('],', start));
  return [...block.matchAll(/^\s*'([^']+)',/gm)].map((m) => m[1]);
}

// data/ subdirectories the site reads (keep them traceable): analysis is imported by
// data-tony-predictions.ts, social-pulse is read by data-social-pulse.ts.
const RUNTIME_READ_DIRS = new Set(['analysis', 'social-pulse']);

// BRO-8165: top-level data/<file> over 10MB must be excluded too (data/*.json was
// skipped above), or be a file a server route reads at runtime.
const TOP_LEVEL_LIMIT_BYTES = 10_000_000;
// Read by server functions at runtime (pending-intake.js etc.); must stay traceable.
// BRO-10111: the last two are imported by src/ and still growing (7.2MB and 5.4MB on 2026-12-28).
const RUNTIME_READ_FILES = new Set(['data/shows.json', 'data/reviews.json', 'data/grosses-history.json', 'data/cast-manifest.json']);

// Tracked top-level blobs, plus whatever is on disk (private core data such as
// reviews.json / mezzanine-productions-raw.json is gitignored, so git ls-tree cannot see it).
function topLevelDataFiles() {
  const out = execFileSync('git', ['ls-tree', '-l', 'HEAD', '--', 'data/'], { cwd: ROOT, encoding: 'utf8' });
  const files = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^\S+ blob \S+\s+(\d+)\t(.+)$/);
    if (m) files.push({ path: m[2], bytes: Number(m[1]) });
  }
  const dir = path.join(ROOT, 'data');
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      const st = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
      if (st && st.isFile()) files.push({ path: `data/${name}`, bytes: st.size });
    }
  }
  return files;
}

function trackedDataDirs() {
  const out = execFileSync('git', ['ls-tree', '-d', '--name-only', 'HEAD', 'data/'], { cwd: ROOT, encoding: 'utf8' });
  return out.split('\n').filter(Boolean).map((p) => p.slice('data/'.length));
}

function isExcluded(dir, excludes) {
  return excludes.includes(`data/${dir}/**`);
}

test('every tracked data/ dir is excluded from function tracing or a declared runtime read', () => {
  const dirs = trackedDataDirs();
  assert.ok(dirs.length > 0, 'git ls-tree returned no data/ dirs');
  const offenders = unclassifiedDataDirs(dirs, tracingExcludes(), RUNTIME_READ_DIRS);
  for (const d of RUNTIME_READ_DIRS) assert.ok(!isExcluded(d, tracingExcludes()), `data/${d} is read by the site and must not be excluded`);
  assert.deepEqual(offenders, [], `add 'data/<dir>/**' to outputFileTracingExcludes in next.config.js (or RUNTIME_READ_DIRS here if the site reads it): ${offenders.join(', ')}`);
});

test('dir rule: red on an unclassified dir of any size, green once excluded or declared (synthetic)', () => {
  assert.deepEqual(unclassifiedDataDirs(['new-dir', 'archive'], ['data/archive/**'], []), ['new-dir']);
  assert.deepEqual(unclassifiedDataDirs(['new-dir'], ['data/new-dir/**'], []), []);
  assert.deepEqual(unclassifiedDataDirs(['new-dir'], [], ['new-dir']), []);
  // a prefix of an excluded name is not itself excluded
  assert.deepEqual(unclassifiedDataDirs(['opening-night'], ['data/opening-night-monitor/**'], []), ['opening-night']);
});

test('the BRO-8147 bulk dirs stay excluded', () => {
  const excludes = tracingExcludes();
  for (const d of ['video-reviews-transcripts', 'pending-fixes', 'archive', 'aggregator-archive', 'aeo', 'seat-research-eval', 'audience-snapshots']) {
    assert.ok(isExcluded(d, excludes), `data/${d}/** missing from outputFileTracingExcludes`);
  }
});

test('no src file names an excluded data dir or file in a path or import', () => {
  // audit: data-core.ts reads it at build time only (BRO-5811 snapshot at runtime).
  // review-texts: the admin routes name GitHub API paths, not local files.
  const BUILD_ONLY = new Set(['audit', 'review-texts']);
  const names = tracingExcludes().map((g) => g.match(/^data\/([^/*]+?)(?:\/\*\*)?$/)?.[1]).filter((d) => d && !BUILD_ONLY.has(d));
  assert.ok(names.length > 20, `parsed only ${names.length} excluded data names`);
  const alt = names.map((n) => n.replace(/\./g, '\\.')).join('|');
  const direct = new RegExp(`(?<!public/)(?<!['"]public['"]\\s*,\\s*['"])\\bdata(?:/|['"]\\s*,\\s*['"])(?:${alt})(?:['"/\`]|$)`, 'm');
  // A name joined onto a variable that already holds the data/ path.
  const viaVar = new RegExp(`\\b\\w*data\\w*\\s*,\\s*['"](?:${alt})['"/]`, 'i');
  const namesExcluded = (src) => {
    const code = src.split('\n').filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join('\n');
    return direct.test(code) || viaVar.test(code);
  };
  for (const bad of [
    "path.join(process.cwd(), 'data', 'precursors')",
    "path.join(\n  process.cwd(),\n  'data',\n  'precursors',\n)",
    "import x from '../../data/precursors/lortel.json'",
    "fs.readFileSync(path.join(DATA_DIR, 'llm-scores', f))",
    "fs.readFileSync(path.join(process.cwd(), 'data', 'show-score.json'))",
  ]) assert.ok(namesExcluded(bad), `should flag: ${bad}`);
  for (const ok of ["import x from '../../data/reviews.json'", '// see data/precursors/lortel.json', "path.join(process.cwd(), 'data', 'cast-manifest.json')"]) {
    assert.ok(!namesExcluded(ok), `should not flag: ${ok}`);
  }
  const files = execFileSync('git', ['grep', '-lE', '(data|readFile|readdir|existsSync|statSync|join\\()', '--', 'src/*.ts', 'src/*.tsx', 'src/*.js', 'src/*.mjs', ':!src/**/__tests__/**'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
  assert.ok(files.length > 100, `git grep listed only ${files.length} src files`);
  assert.deepEqual(files.filter((f) => namesExcluded(fs.readFileSync(path.join(ROOT, f), 'utf8'))), []);
});

test('every top-level data/ file over 10MB is excluded from function tracing or a declared runtime read', () => {
  const offenders = topLevelDataOffenders(topLevelDataFiles(), tracingExcludes(), RUNTIME_READ_FILES, TOP_LEVEL_LIMIT_BYTES);
  assert.deepEqual(offenders, [], `add the file to outputFileTracingExcludes in next.config.js (or RUNTIME_READ_FILES if a server route reads it): ${offenders.join(', ')}`);
});

test('top-level rule: red on an unexcluded big file, green once excluded or declared (synthetic)', () => {
  const big = [{ path: 'data/new-bulk-dump.json', bytes: 60_000_000 }, { path: 'data/small.json', bytes: 1_000_000 }, { path: 'data/sub/deep.json', bytes: 90_000_000 }];
  assert.deepEqual(topLevelDataOffenders(big, ['data/archive/**'], RUNTIME_READ_FILES, TOP_LEVEL_LIMIT_BYTES), ['data/new-bulk-dump.json (60.0MB)']);
  assert.deepEqual(topLevelDataOffenders(big, ['data/new-bulk-dump.json'], [], TOP_LEVEL_LIMIT_BYTES), []);
  assert.deepEqual(topLevelDataOffenders(big, [], ['data/new-bulk-dump.json'], TOP_LEVEL_LIMIT_BYTES), []);
  // glob excludes used in next.config.js
  assert.deepEqual(topLevelDataOffenders([{ path: 'data/reviews.json.pre-symlink-backup', bytes: 13_500_000 }], ['data/*.pre-symlink-backup'], [], TOP_LEVEL_LIMIT_BYTES), []);
  // recursive globs match zero directories too (BRO-8165 review)
  assert.deepEqual(topLevelDataOffenders([{ path: 'data/large.json', bytes: 20_000_000 }], ['data/**/*.json'], [], TOP_LEVEL_LIMIT_BYTES), []);
  // exactly at the limit passes
  assert.deepEqual(topLevelDataOffenders([{ path: 'data/x.json', bytes: TOP_LEVEL_LIMIT_BYTES }], [], [], TOP_LEVEL_LIMIT_BYTES), []);
});
