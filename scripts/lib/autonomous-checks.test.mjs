import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const checks = require('./autonomous-checks.js');
const {
  decideChecks, cardCheckArgv, checksEnv, isUiDiff, hasSrcChange,
  prepareCheckWorkdir, staleNestedDeps, resolveInstallRoot, resolveDataRoot, runSafeChecks, readTsxManifest, readTsxRunTests, BUILD_TIMEOUT_MS, BUILD_ENV,
} = checks;

const never = () => false;
const always = () => true;
const present = (...paths) => f => paths.includes(f);
const names = list => list.map(c => c.name);

// ── decideChecks: tier 1 (unchanged behavior) ───────────────────────────────

test('tier 1: colocated tests + tsc only, never lint or build', () => {
  const exists = present('scripts/lib/foo.test.mjs', 'tests/unit/bar.test.mjs');
  const out = decideChecks(['scripts/lib/foo.js', 'tests/unit/bar.test.mjs', 'src/lib/x.ts'], exists);
  assert.deepEqual(names(out), ['colocated-tests', 'tsc']);
  assert.deepEqual(out[0].argv, ['node', '--test', '--test-reporter=tap', 'scripts/lib/foo.test.mjs', 'tests/unit/bar.test.mjs']);
  assert.deepEqual(out[1].argv, ['npx', 'tsc', '--noEmit']);
});

test('tier 1: docs/memory-only diff has nothing to run', () => {
  assert.deepEqual(decideChecks(['docs/readme.md', 'memory/x.md'], never), []);
});

// ── decideChecks: tier 3 (S2-T4) ────────────────────────────────────────────

test('tier 3: a src/ diff yields tsc + lint + build', () => {
  const out = decideChecks(['src/components/Foo.tsx'], never, { tier: 3 });
  assert.deepEqual(names(out), ['tsc', 'next lint', 'next build']);
  const build = out.find(c => c.name === 'next build');
  assert.deepEqual(build.argv, ['npm', 'run', 'build'], 'uses project bundler flags and prebuild');
  assert.equal(build.build, true);
  assert.equal(build.timeoutMs, BUILD_TIMEOUT_MS, 'build gets its own longer timeout');
});

test('tier 3: a non-ts src/ diff (css) still lints and builds', () => {
  assert.deepEqual(names(decideChecks(['src/app/globals.css'], never, { tier: 3 })), ['next lint', 'next build']);
});

test('tier 3: buildCheck:false drops only the build', () => {
  assert.deepEqual(
    names(decideChecks(['src/components/Foo.tsx'], never, { tier: 3, buildCheck: false })),
    ['tsc', 'next lint']);
});

test('tier 3: a scripts/ diff yields colocated tests + node --check, no lint/build', () => {
  const exists = present('scripts/lib/foo.test.mjs', 'scripts/lib/foo.js', 'scripts/bare.js');
  const out = decideChecks(['scripts/lib/foo.js', 'scripts/bare.js'], exists, { tier: 3 });
  assert.deepEqual(names(out), ['colocated-tests', 'node --check scripts/bare.js', 'node --check scripts/lib/foo.js']);
  assert.deepEqual(out[1].argv, ['node', '--check', 'scripts/bare.js']);
});

test('tier 3: a test file is not double-run through node --check', () => {
  const out = decideChecks(['scripts/lib/foo.test.mjs'], always, { tier: 3 });
  assert.deepEqual(names(out), ['colocated-tests']);
});

// BRO-2247: same TS-resolution trap BRO-2218 fixed in isSafeCheckCommand, here
// at the auto-derivation call site — a colocated .test.ts must be found (not
// just .test.mjs) and routed through tsx (not plain node, which can't parse
// TS syntax or resolve a TS module's extensionless internal imports).
test('tier 3: a colocated .test.ts is derived and routed through tsx, not plain node', () => {
  const exists = f => f === 'scripts/lib/foo.test.ts';
  const out = decideChecks(['scripts/lib/foo.ts'], exists, { tier: 3 });
  const tsxCheck = out.find(c => c.name === 'colocated-tests-tsx');
  assert.ok(tsxCheck, 'a colocated .test.ts must be auto-derived');
  assert.deepEqual(tsxCheck.argv, ['npx', 'tsx', '--test', '--test-reporter=tap', 'scripts/lib/foo.test.ts']);
  assert.equal(out.some(c => c.name === 'colocated-tests'), false,
    'a .test.ts colocated file must never be handed to plain node --test');
});

test('tier 3: a diff mixing .test.mjs and .test.ts colocated tests runs two separate batches', () => {
  const exists = f => f === 'scripts/lib/foo.test.mjs' || f === 'scripts/lib/bar.test.ts';
  const out = decideChecks(['scripts/lib/foo.js', 'scripts/lib/bar.ts'], exists, { tier: 3 });
  const byName = Object.fromEntries(out.map(c => [c.name, c]));
  assert.deepEqual(byName['colocated-tests'].argv, ['node', '--test', '--test-reporter=tap', 'scripts/lib/foo.test.mjs']);
  assert.deepEqual(byName['colocated-tests-tsx'].argv, ['npx', 'tsx', '--test', '--test-reporter=tap', 'scripts/lib/bar.test.ts']);
});

// Real-filesystem, real-execution proof (not just an argv assertion): a
// fixture .ts source with a colocated .test.ts is found on disk by the real
// decideChecks() and the derived check actually PASSES under tsx. The test
// imports its sibling module via an EXTENSIONLESS path (`./foo`, not
// `./foo.js`) — the exact case BRO-2218/BRO-2247 exist to fix. That is not
// merely non-idiomatic; recent Node versions (22.6+) natively strip TS type
// annotations, so a fixture that only relied on a type annotation being
// "invalid JS" would silently pass under PLAIN `node --test` too and prove
// nothing (caught in review — the first cut of this fixture had exactly that
// gap on this machine's Node version). An extensionless internal import
// fails ERR_MODULE_NOT_FOUND under plain node on every Node version — only
// tsx's TS-aware resolver follows it — so a pass here can only mean tsx ran.
test('a real colocated .test.ts fixture is auto-derived and actually passes under tsx (BRO-2247)', () => {
  const gitCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const repoRoot = path.dirname(path.resolve(gitCommonDir));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-tsx-'));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'foo.ts'), 'export const x: number = 1;\n');
  fs.writeFileSync(path.join(dir, 'scripts', 'foo.test.ts'), [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { x } from './foo';",
    "test('trivial', () => { assert.equal(x, 1); });",
    '',
  ].join('\n'));

  const results = runSafeChecks({
    cwd: dir, changedFiles: ['scripts/foo.ts'], isSafeCheckCommand: () => false, tier: 3, prepareFrom: repoRoot,
  });
  const byName = Object.fromEntries(results.map(r => [r.name, r]));
  assert.ok(byName['colocated-tests-tsx'], 'the real filesystem colocated .test.ts must be auto-derived');
  assert.equal(byName['colocated-tests-tsx'].pass, true, byName['colocated-tests-tsx'].detail);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// BRO-4525: a `.test.mjs` that imports a `.ts` module is listed in
// tests/unit-test-manifest-tsx.txt, and test.yml runs it under tsx. The land
// gauntlet ran it with plain `node --test` and refused the landing with
// ERR_UNKNOWN_FILE_EXTENSION (Node 20). The manifest now picks the runner.
test('a changed .test.mjs listed in the tsx manifest runs under tsx; an unlisted one under node', () => {
  const tsxManifest = new Set(['tests/unit/uses-ts.test.mjs']);
  const out = decideChecks(['tests/unit/uses-ts.test.mjs', 'tests/unit/plain.test.mjs'], always, { tier: 3, tsxManifest });
  const byName = Object.fromEntries(out.map(c => [c.name, c]));
  assert.deepEqual(byName['colocated-tests-tsx'].argv, ['npx', 'tsx', '--test', '--test-reporter=tap', 'tests/unit/uses-ts.test.mjs']);
  assert.deepEqual(byName['colocated-tests'].argv, ['node', '--test', '--test-reporter=tap', 'tests/unit/plain.test.mjs']);
});

test('a colocated .test.mjs listed in the tsx manifest runs under tsx', () => {
  const exists = f => f === 'scripts/lib/foo.test.mjs';
  const tsxManifest = new Set(['scripts/lib/foo.test.mjs']);
  const out = decideChecks(['scripts/lib/foo.js'], exists, { tier: 3, tsxManifest });
  assert.deepEqual(names(out).filter(n => n.startsWith('colocated')), ['colocated-tests-tsx']);
});

test('readTsxRunTests unions the tsx and e2e manifests (both run under tsx in test.yml), tolerating a missing one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-tsxrun-'));
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.writeFileSync(path.join(dir, 'tests/unit-test-manifest.txt'), 'tests/unit/node-only.test.mjs\n');
  fs.writeFileSync(path.join(dir, 'tests/unit-test-manifest-tsx.txt'), '# c\ntests/unit/a.test.ts\ntests/unit/both.test.mjs\n');
  assert.deepEqual([...readTsxRunTests(dir)].sort(), ['tests/unit/a.test.ts', 'tests/unit/both.test.mjs']);
  fs.writeFileSync(path.join(dir, 'tests/e2e-unit-test-manifest.txt'), 'tests/unit/both.test.mjs\ntests/unit/outlet-id-mapper.test.mjs\n');
  assert.deepEqual([...readTsxRunTests(dir)].sort(),
    ['tests/unit/a.test.ts', 'tests/unit/both.test.mjs', 'tests/unit/outlet-id-mapper.test.mjs']);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('TSX_RUN_MANIFESTS matches test-manifest.js TSX_MANIFESTS (a new tsx-run manifest must reach Land too)', () => {
  assert.deepEqual([...checks.TSX_RUN_MANIFESTS].sort(), [...require('./test-manifest.js').TSX_MANIFESTS].sort());
});

test('an edited e2e-listed test that imports .ts runs under tsx in the real repo (Land run 37989385716, BRO-4930)', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
  const f = 'tests/unit/outlet-id-mapper.test.mjs';
  const out = decideChecks([f], () => true, { tier: 3, tsxManifest: readTsxRunTests(root) });
  const tsx = out.find(c => c.name === 'colocated-tests-tsx');
  assert.ok(tsx && tsx.argv.includes(f), 'outlet-id-mapper.test.mjs must route to colocated-tests-tsx');
  assert.ok(!out.some(c => c.name === 'colocated-tests'), 'and never to plain node --test');
});

test('readTsxManifest reads the real manifest and is empty when the file is missing', () => {
  const real = readTsxManifest(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..'));
  assert.ok(real.size > 10, `expected the repo's tsx manifest, got ${real.size} entries`);
  assert.ok([...real].some(f => f.endsWith('.test.mjs')), 'the manifest lists .test.mjs files that need tsx');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-nomanifest-'));
  assert.equal(readTsxManifest(empty).size, 0);
  fs.rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// Real execution: the fixture's .ts uses an enum, which plain node rejects on
// every version (Node 20: unknown .ts extension; Node 22+: enum is not
// strippable), so a pass proves runSafeChecks read the manifest from cwd and
// ran the test under tsx.
test('runSafeChecks reads the tsx manifest from cwd and the test actually passes under tsx (BRO-4525)', () => {
  const gitCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const repoRoot = path.dirname(path.resolve(gitCommonDir));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-tsx-mjs-'));
  fs.mkdirSync(path.join(dir, 'tests', 'unit'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'flag.ts'), 'enum E { A = 1 }\nexport const x = E.A;\n');
  fs.writeFileSync(path.join(dir, 'tests', 'unit', 'flag.test.mjs'), [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { x } from '../../src/flag.ts';",
    "test('enum value', () => { assert.equal(x, 1); });",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'tests', 'unit-test-manifest-tsx.txt'), 'tests/unit/flag.test.mjs\n');

  const results = runSafeChecks({
    cwd: dir, changedFiles: ['tests/unit/flag.test.mjs'], isSafeCheckCommand: () => false, tier: 3, prepareFrom: repoRoot,
  });
  const byName = Object.fromEntries(results.map(r => [r.name, r]));
  assert.equal(byName['colocated-tests'], undefined, 'a tsx-manifest test must never go to plain node --test');
  assert.ok(byName['colocated-tests-tsx'], 'the tsx-manifest .test.mjs must be routed to the tsx batch');
  assert.equal(byName['colocated-tests-tsx'].pass, true, byName['colocated-tests-tsx'].detail);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// `git diff --name-only` lists the paths a branch deleted. A deleted test or
// script must not become a check: node --test / node --check on a missing path
// exits 1 and refuses a branch whose only change is removing a dead file
// (0832d4845 deleted og-image-size-contract.test.mjs; bbd0c54cb deleted a
// one-off sweep script).
test('a deleted .test.mjs, .test.ts or tier-3 script yields no check on that file', () => {
  const tsxManifest = new Set(['tests/unit/gone-tsx.test.mjs']);
  const deleted = ['scripts/lib/gone.test.mjs', 'tests/unit/gone-tsx.test.mjs', 'scripts/gone-sweep.js'];
  assert.deepEqual(decideChecks(deleted, never, { tier: 3, tsxManifest }), []);
  assert.deepEqual(decideChecks(deleted, never, { tier: 1, tsxManifest }), []);
  // A deleted .ts still earns the project-wide tsc (its importers can break),
  // but never a test run of the missing file itself.
  assert.deepEqual(names(decideChecks(['scripts/lib/gone.test.ts'], never, { tier: 3 })), ['tsc']);
});

test('a diff mixing a deleted test with a surviving one runs only the survivor', () => {
  const out = decideChecks(['scripts/lib/gone.test.mjs', 'scripts/lib/kept.test.mjs', 'scripts/gone.js', 'scripts/kept.js'],
    present('scripts/lib/kept.test.mjs', 'scripts/kept.js'), { tier: 3 });
  assert.deepEqual(names(out), ['colocated-tests', 'node --check scripts/kept.js']);
  assert.deepEqual(out[0].argv, ['node', '--test', '--test-reporter=tap', 'scripts/lib/kept.test.mjs']);
});

test('tier 1 never gains the tier-3 checks for the same diff', () => {
  const files = ['src/components/Foo.tsx', 'scripts/bare.js'];
  const t1 = names(decideChecks(files, present('scripts/bare.js'), { tier: 1 }));
  const t3 = names(decideChecks(files, present('scripts/bare.js'), { tier: 3 }));
  assert.deepEqual(t1, ['tsc']);
  assert.ok(t3.includes('next build') && t3.includes('node --check scripts/bare.js'));
});

test('decideChecks is deterministic for the same input (parity precondition)', () => {
  const files = ['src/components/Foo.tsx', 'scripts/lib/foo.js', 'tests/unit/x.test.mjs'];
  const a = decideChecks(files, always, { tier: 3 });
  const b = decideChecks([...files].reverse(), always, { tier: 3 });
  assert.deepEqual(names(a).sort(), names(b).sort());
});

// ── card check ──────────────────────────────────────────────────────────────

test('cardCheckArgv refuses anything the validator rejects', () => {
  const safe = c => c === 'npx tsc --noEmit';
  assert.deepEqual(cardCheckArgv('npx tsc --noEmit', safe), ['npx', 'tsc', '--noEmit']);
  assert.equal(cardCheckArgv('rm -rf /', safe), null);
  assert.equal(cardCheckArgv('', safe), null);
  assert.equal(cardCheckArgv(null, safe), null);
});

// ── env ─────────────────────────────────────────────────────────────────────

test('checksEnv strips secrets, fakes HOME, and disables git prompting', () => {
  const env = checksEnv({ env: { PATH: '/bin', HOME: '/Users/real', NOTION_API_KEY: 'secret', ANTHROPIC_API_KEY: 'k', RESEND_API_KEY: 'r' } });
  assert.equal(env.NOTION_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.RESEND_API_KEY, undefined);
  assert.equal(env.PATH, '/bin');
  assert.notEqual(env.HOME, '/Users/real');
  assert.ok(fs.existsSync(env.HOME), 'fake HOME is a real empty dir');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
});

test('checksEnv keeps CA/proxy trust vars but never GitHub tokens (BRO-5661)', () => {
  const env = checksEnv({ env: {
    PATH: '/bin', NODE_EXTRA_CA_CERTS: '/ca.crt', SSL_CERT_FILE: '/ca.crt', CURL_CA_BUNDLE: '/ca.crt', REQUESTS_CA_BUNDLE: '/ca.crt',
    HTTPS_PROXY: 'http://127.0.0.1:1', https_proxy: 'http://127.0.0.1:1', NO_PROXY: 'localhost', no_proxy: 'localhost',
    GH_TOKEN: 'ghp_x', GITHUB_TOKEN: 'ghs_x', GH_ENTERPRISE_TOKEN: 'e', HTTP_PROXY: 'http://u:p@h',
  } });
  for (const k of checks.NETWORK_ENV) assert.ok(env[k], `${k} kept`);
  assert.equal(env.NODE_USE_ENV_PROXY, undefined, 'not forced: it adds a warning to every Node child\'s stderr');
  for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'HTTP_PROXY']) assert.equal(env[k], undefined, `${k} dropped`);
  for (const k of checks.NETWORK_ENV) assert.doesNotMatch(k, /TOKEN|KEY|SECRET|PASS/i, 'allow-list holds no credential names');
  const bare = checksEnv({ env: { PATH: '/bin' } });
  for (const k of checks.NETWORK_ENV) assert.equal(bare[k], undefined, 'absent stays absent (Mac/CI unchanged)');
});

test('checksEnv gives checks a heap floor that takes effect and never lowers the default (BRO-4757)', () => {
  const env = checksEnv({ env: { PATH: process.env.PATH, NODE_OPTIONS: '--require /tmp/evil.js' } });
  assert.doesNotMatch(env.NODE_OPTIONS, /--require/, 'caller NODE_OPTIONS is not inherited');
  const out = execFileSync(process.execPath, ['-e', 'console.log(require("v8").getHeapStatistics().heap_size_limit)'], { env, encoding: 'utf8' });
  const childMb = Number(out.trim()) / (1024 * 1024);
  const ownMb = require('v8').getHeapStatistics().heap_size_limit / (1024 * 1024);
  assert.ok(childMb >= checks.CHECK_HEAP_MB, `child heap ${childMb}MB below the ${checks.CHECK_HEAP_MB}MB floor`);
  assert.ok(childMb >= ownMb - 64, `child heap ${childMb}MB lower than this machine's default ${ownMb}MB`);
});

test('checksEnv HOME turns off git auto-maintenance even for receive-pack in a local bare remote (BRO-4749)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-env-gc-'));
  try {
    fs.mkdirSync(path.join(tmp, 'home'));
    const env = checksEnv({ env: { PATH: process.env.PATH }, home: path.join(tmp, 'home') });
    const trace = path.join(tmp, 'trace.log');
    const genv = { ...env, GIT_TRACE: trace, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const g = (cwd, ...a) => execFileSync('git', a, { cwd, env: genv, stdio: 'pipe' });
    g(tmp, 'init', '-q', '--bare', 'origin.git');
    g(tmp, 'init', '-q', 'w');
    fs.writeFileSync(path.join(tmp, 'w', 'f'), 'x');
    g(path.join(tmp, 'w'), 'add', 'f');
    g(path.join(tmp, 'w'), 'commit', '-qm', 'c');
    g(path.join(tmp, 'w'), 'push', '-q', path.join(tmp, 'origin.git'), 'HEAD:refs/heads/main');
    assert.doesNotMatch(fs.readFileSync(trace, 'utf8'), /run_command: git maintenance run --auto/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('checksEnv build mode adds the NEXT_PUBLIC allow-list and nothing else', () => {
  const env = checksEnv({ env: { PATH: '/bin', NOTION_API_KEY: 'secret', NEXT_PUBLIC_SNEAKY: 'x' }, build: true });
  assert.equal(env.NEXT_PUBLIC_FEATURES, BUILD_ENV.NEXT_PUBLIC_FEATURES);
  assert.equal(env.NEXT_PUBLIC_SNEAKY, undefined, 'ambient NEXT_PUBLIC_* is not inherited — only the explicit set');
  assert.equal(env.NOTION_API_KEY, undefined);
});

// ── UI predicate (S2-T6) ────────────────────────────────────────────────────

test('isUiDiff sees component/style changes, not lib or script changes', () => {
  assert.equal(isUiDiff(['src/components/ShowCard.tsx']), true);
  assert.equal(isUiDiff(['src/app/globals.css']), true);
  assert.equal(isUiDiff(['tailwind.config.js']), true);
  assert.equal(isUiDiff(['src/lib/format.ts']), false);
  assert.equal(isUiDiff(['scripts/lib/foo.js']), false);
  assert.equal(isUiDiff([]), false);
});

// An image swap changes the page as surely as a class name does. The first
// cut of this predicate missed public/ entirely and would have handed out a
// normal approve link for it (ship-check finding).
test('isUiDiff sees render-affecting assets outside src/', () => {
  assert.equal(isUiDiff(['public/images/hero.png']), true);
  assert.equal(isUiDiff(['public/logo.SVG']), true, 'case-insensitive extension');
  assert.equal(isUiDiff(['src/app/show/[slug]/opengraph-image.tsx']), true);
  assert.equal(isUiDiff(['public/data/show-lookup.json']), false, 'data under public/ is not a look change');
});

// The build env is a hand-maintained mirror of package.json's auth-aware
// build script. When that script gains or loses a flag, this fails loudly
// instead of the loop silently verifying a DIFFERENT build than the one that
// ships (ship-check finding: a second config surface that can drift).
test('BUILD_ENV feature flags match package.json build:ugc', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const script = pkg.scripts['build:ugc'] || '';
  const m = /NEXT_PUBLIC_FEATURES=([^\s]+)/.exec(script);
  assert.ok(m, 'build:ugc should still set NEXT_PUBLIC_FEATURES');
  const fromPkg = m[1].split(',').sort();
  const fromEnv = BUILD_ENV.NEXT_PUBLIC_FEATURES.split(',').sort();
  assert.deepEqual(fromEnv, fromPkg,
    'BUILD_ENV.NEXT_PUBLIC_FEATURES drifted from package.json build:ugc — the loop would verify a different build than ships');
});

test('hasSrcChange', () => {
  assert.equal(hasSrcChange(['src/lib/format.ts']), true);
  assert.equal(hasSrcChange(['scripts/x.js', 'docs/y.md']), false);
});

// ── workdir prep ────────────────────────────────────────────────────────────

test('prepareCheckWorkdir fills gaps only and never overwrites tracked files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-prep-'));
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(wt, 'data'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'data', 'shows.json'), '{"from":"repo"}');
  fs.writeFileSync(path.join(repo, 'data', 'tracked.json'), '{"from":"repo"}');
  fs.writeFileSync(path.join(wt, 'data', 'tracked.json'), '{"from":"worktree"}');

  const linked = prepareCheckWorkdir(wt, repo);

  assert.ok(linked.includes(path.join('data', 'shows.json')), 'missing file was linked');
  assert.ok(linked.includes('node_modules'), 'node_modules was linked');
  assert.ok(!linked.includes(path.join('data', 'tracked.json')), 'existing file untouched');
  assert.equal(JSON.parse(fs.readFileSync(path.join(wt, 'data', 'tracked.json'), 'utf8')).from, 'worktree');
  assert.equal(JSON.parse(fs.readFileSync(path.join(wt, 'data', 'shows.json'), 'utf8')).from, 'repo');
  // COPIED, not linked: implementer-authored check code must not get a
  // writable handle on the owner's private data repo (ship-check finding).
  assert.equal(fs.lstatSync(path.join(wt, 'data', 'shows.json')).isSymbolicLink(), false);
  fs.writeFileSync(path.join(wt, 'data', 'shows.json'), '{"from":"malicious-test"}');
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'data', 'shows.json'), 'utf8')).from, 'repo',
    'writing the worktree copy must not reach the source');
  assert.equal(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), true, 'node_modules stays a link');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// ── own install when the tree pins different packages (BRO-5210) ─────────────

function depsFixture({ installed, pinned }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-deps-'));
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(wt, { recursive: true });
  for (const [name, version] of Object.entries(installed)) {
    fs.mkdirSync(path.join(repo, 'node_modules', name), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
  }
  const packages = { '': { dependencies: {}, devDependencies: {} } };
  for (const [name, version] of Object.entries(pinned)) {
    packages[''][name === 'typescript' ? 'devDependencies' : 'dependencies'][name] = `^${version}`;
    packages[`node_modules/${name}`] = { version };
  }
  fs.writeFileSync(path.join(wt, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
  return { root, repo, wt };
}

test('prepareCheckWorkdir: a tree pinning different top-level versions gets its own install, not the stale symlink', () => {
  const { root, repo, wt } = depsFixture({ installed: { next: '14.2.35', react: '18.3.1' }, pinned: { next: '15.5.27', react: '18.3.1' } });
  const calls = [];
  const linked = prepareCheckWorkdir(wt, repo, { install: (dir) => { calls.push(dir); fs.mkdirSync(path.join(dir, 'node_modules')); return true; } });
  assert.deepEqual(calls, [wt]);
  assert.equal(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), false);
  assert.ok(linked.some(l => l.startsWith('node_modules (npm ci') && l.includes('next 14.2.35->15.5.27')), linked.join(' | '));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('prepareCheckWorkdir: matching installed versions keep the symlink and never install', () => {
  const { root, repo, wt } = depsFixture({ installed: { next: '15.5.27', typescript: '5.9.3' }, pinned: { next: '15.5.27', typescript: '5.9.3' } });
  const linked = prepareCheckWorkdir(wt, repo, { install: () => { throw new Error('must not install'); } });
  assert.ok(linked.includes('node_modules'));
  assert.equal(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), true);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('prepareCheckWorkdir: a failed install removes its partial tree and falls back to the symlink, with a FAILED marker', () => {
  const { root, repo, wt } = depsFixture({ installed: { react: '18.3.1' }, pinned: { react: '19.3.0' } });
  const linked = prepareCheckWorkdir(wt, repo, { install: (dir) => { fs.mkdirSync(path.join(dir, 'node_modules', 'half'), { recursive: true }); return false; } });
  assert.equal(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), true, 'partial tree replaced by the link');
  assert.ok(linked.some(l => l.includes('npm ci FAILED')), linked.join(' | '));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('prepareCheckWorkdir: an existing workdir node_modules or an unreadable lockfile never triggers an install', () => {
  const { root, repo, wt } = depsFixture({ installed: { react: '18.3.1' }, pinned: { react: '19.3.0' } });
  fs.mkdirSync(path.join(wt, 'node_modules'));
  const never = { install: () => { throw new Error('must not install'); } };
  prepareCheckWorkdir(wt, repo, never);
  fs.rmSync(path.join(wt, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'package-lock.json'), 'not json');
  const linked = prepareCheckWorkdir(wt, repo, never);
  assert.ok(linked.includes('node_modules'));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// Nested drift (BRO-5216): the hidden lockfile npm writes on every install
// records what is really under the install root, below the top level too.
function writeHiddenLock(repo, packages) {
  fs.writeFileSync(path.join(repo, 'node_modules', '.package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
}

test('prepareCheckWorkdir: an override or nested-only bump (top level unchanged) still gets its own install', () => {
  const { root, repo, wt } = depsFixture({ installed: { cheerio: '1.0.0' }, pinned: { cheerio: '1.0.0' } });
  const lock = JSON.parse(fs.readFileSync(path.join(wt, 'package-lock.json'), 'utf8'));
  lock.packages['node_modules/cheerio/node_modules/undici'] = { version: '6.24.1' };
  fs.writeFileSync(path.join(wt, 'package-lock.json'), JSON.stringify(lock));
  writeHiddenLock(repo, { 'node_modules/cheerio': { version: '1.0.0' }, 'node_modules/cheerio/node_modules/undici': { version: '6.21.0' } });
  const calls = [];
  const linked = prepareCheckWorkdir(wt, repo, { install: (dir) => { calls.push(dir); fs.mkdirSync(path.join(dir, 'node_modules')); return { ok: true }; } });
  assert.deepEqual(calls, [wt]);
  assert.ok(linked.some(l => l.includes('cheerio/node_modules/undici 6.21.0->6.24.1')), linked.join(' | '));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('staleNestedDeps: a matching hidden lockfile, absent optional entries and link entries are not drift', () => {
  const { root, repo, wt } = depsFixture({ installed: { next: '15.5.27' }, pinned: { next: '15.5.27' } });
  const lock = JSON.parse(fs.readFileSync(path.join(wt, 'package-lock.json'), 'utf8'));
  lock.packages['node_modules/@next/swc-win32-x64-msvc'] = { version: '15.5.27', optional: true };
  lock.packages['node_modules/local-pkg'] = { resolved: 'packages/local', link: true };
  fs.writeFileSync(path.join(wt, 'package-lock.json'), JSON.stringify(lock));
  writeHiddenLock(repo, { 'node_modules/next': { version: '15.5.27' } });
  assert.deepEqual(staleNestedDeps(wt, repo), []);
  const linked = prepareCheckWorkdir(wt, repo, { install: () => { throw new Error('must not install'); } });
  assert.ok(linked.includes('node_modules'));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('staleNestedDeps: dev entries absent from an --omit=dev root and registry-URL-only differences are not drift; a moved git dep is', () => {
  const { root, repo, wt } = depsFixture({ installed: { next: '15.5.27' }, pinned: { next: '15.5.27' } });
  const lock = JSON.parse(fs.readFileSync(path.join(wt, 'package-lock.json'), 'utf8'));
  lock.packages['node_modules/next'].resolved = 'https://registry.npmjs.org/next/-/next-15.5.27.tgz';
  lock.packages['node_modules/eslint'] = { version: '9.0.0', dev: true };
  lock.packages['node_modules/gitpkg'] = { version: '1.0.0', resolved: 'git+ssh://git@github.com/x/gitpkg.git#bbb' };
  fs.writeFileSync(path.join(wt, 'package-lock.json'), JSON.stringify(lock));
  writeHiddenLock(repo, {
    'node_modules/next': { version: '15.5.27', resolved: 'https://mirror.example/next/-/next-15.5.27.tgz' },
    'node_modules/gitpkg': { version: '1.0.0', resolved: 'git+ssh://git@github.com/x/gitpkg.git#aaa' },
  });
  assert.deepEqual(staleNestedDeps(wt, repo), ['gitpkg 1.0.0->1.0.0']);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('prepareCheckWorkdir: a top-level drift seen by both checks is counted once', () => {
  const { root, repo, wt } = depsFixture({ installed: { next: '14.2.35' }, pinned: { next: '15.5.27' } });
  writeHiddenLock(repo, { 'node_modules/next': { version: '14.2.35' } });
  const linked = prepareCheckWorkdir(wt, repo, { install: (dir) => { fs.mkdirSync(path.join(dir, 'node_modules')); return { ok: true }; } });
  assert.ok(linked.some(l => l.includes('npm ci: 1 package version(s) differ')), linked.join(' | '));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('prepareCheckWorkdir: a failed install names its kept log in the FAILED marker', () => {
  const { root, repo, wt } = depsFixture({ installed: { react: '18.3.1' }, pinned: { react: '19.3.0' } });
  const linked = prepareCheckWorkdir(wt, repo, { install: () => ({ ok: false, logPath: '/tmp/npm-ci-x.log' }) });
  assert.ok(linked.some(l => l.includes('npm ci FAILED') && l.includes('log /tmp/npm-ci-x.log')), linked.join(' | '));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// ── resolveInstallRoot (BRO-3907) ────────────────────────────────────────────

test('resolveInstallRoot: a repo with its own node_modules is returned unchanged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-root-'));
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  assert.equal(resolveInstallRoot(root), root);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('resolveInstallRoot: a git WORKTREE with no node_modules of its own resolves to the main checkout that has one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-root-wt-'));
  const main = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(main, { recursive: true });
  fs.mkdirSync(path.join(main, 'node_modules'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: main });
  execFileSync('git', ['config', 'user.email', 'a@b.c'], { cwd: main });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: main });
  fs.writeFileSync(path.join(main, 'x.txt'), 'x');
  execFileSync('git', ['add', 'x.txt'], { cwd: main });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: main });
  execFileSync('git', ['worktree', 'add', '-q', '--detach', wt], { cwd: main });

  // The worktree itself has no node_modules — resolveInstallRoot must find
  // the main checkout's via `git rev-parse --git-common-dir`, not just give up.
  // realpathSync on both sides: git's --path-format=absolute resolves macOS's
  // /tmp -> /private/tmp symlink, so a literal string compare against the
  // unresolved mkdtempSync path would spuriously fail on this platform alone.
  assert.equal(fs.existsSync(path.join(wt, 'node_modules')), false);
  assert.equal(fs.realpathSync(resolveInstallRoot(wt)), fs.realpathSync(main));

  execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: main });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('resolveInstallRoot: a plain non-git directory with no node_modules fails closed to the input path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-root-plain-'));
  assert.equal(resolveInstallRoot(root), root);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('resolveInstallRoot: a worktree whose MAIN checkout also lacks node_modules fails closed to the input path (never invents a phantom root)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-root-nomod-'));
  const main = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(main, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: main });
  execFileSync('git', ['config', 'user.email', 'a@b.c'], { cwd: main });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: main });
  fs.writeFileSync(path.join(main, 'x.txt'), 'x');
  execFileSync('git', ['add', 'x.txt'], { cwd: main });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: main });
  execFileSync('git', ['worktree', 'add', '-q', '--detach', wt], { cwd: main });

  assert.equal(resolveInstallRoot(wt), wt);

  execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: main });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// ── resolveDataRoot (BRO-9154) ──────────────────────────────────────────────
// Sessions work in worktrees, which have no gitignored data/*.json. The Done gate
// copied core data from the worktree, so every data-reading check failed on
// ENOENT data/shows.json there (BRO-8711) and sessions asked the owner to close cards.
function worktreeFixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const main = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(main, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: main });
  execFileSync('git', ['config', 'user.email', 'a@b.c'], { cwd: main });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: main });
  fs.writeFileSync(path.join(main, 'x.txt'), 'x');
  execFileSync('git', ['add', 'x.txt'], { cwd: main });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: main });
  execFileSync('git', ['worktree', 'add', '-q', '--detach', wt], { cwd: main });
  const done = () => {
    execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: main });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  return { root, main, wt, done };
}

test('resolveDataRoot + prepareCheckWorkdir: a data-less worktree gets the main checkout core data (copied, not linked)', () => {
  const f = worktreeFixture('data-root-wt-');
  fs.mkdirSync(path.join(f.main, 'data'), { recursive: true });
  fs.writeFileSync(path.join(f.main, 'data', 'shows.json'), '{"from":"main"}');
  assert.equal(fs.realpathSync(resolveDataRoot(f.wt)), fs.realpathSync(f.main));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'data-root-work-'));
  prepareCheckWorkdir(work, f.wt, { install: () => true });
  const copied = path.join(work, 'data', 'shows.json');
  assert.equal(fs.readFileSync(copied, 'utf8'), '{"from":"main"}');
  assert.equal(fs.lstatSync(copied).isSymbolicLink(), false);
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  // Partial worktree data: its own reviews.json wins, only the missing shows.json comes from main.
  fs.writeFileSync(path.join(f.main, 'data', 'reviews.json'), '{"from":"main"}');
  fs.mkdirSync(path.join(f.wt, 'data'), { recursive: true });
  fs.writeFileSync(path.join(f.wt, 'data', 'reviews.json'), '{"from":"wt"}');
  const work2 = fs.mkdtempSync(path.join(os.tmpdir(), 'data-root-work-'));
  prepareCheckWorkdir(work2, f.wt, { install: () => true });
  assert.equal(fs.readFileSync(path.join(work2, 'data', 'reviews.json'), 'utf8'), '{"from":"wt"}');
  assert.equal(fs.readFileSync(path.join(work2, 'data', 'shows.json'), 'utf8'), '{"from":"main"}');
  fs.rmSync(work2, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  f.done();
});

test('resolveDataRoot: a worktree with its own data keeps it; a dangling own link falls through; no data anywhere stays put', () => {
  const f = worktreeFixture('data-root-own-');
  fs.mkdirSync(path.join(f.main, 'data'), { recursive: true });
  fs.writeFileSync(path.join(f.main, 'data', 'shows.json'), '{"from":"main"}');
  fs.mkdirSync(path.join(f.wt, 'data'), { recursive: true });
  fs.symlinkSync(path.join(f.root, 'nowhere.json'), path.join(f.wt, 'data', 'shows.json'));
  assert.equal(fs.realpathSync(resolveDataRoot(f.wt)), fs.realpathSync(f.main));
  fs.unlinkSync(path.join(f.wt, 'data', 'shows.json'));
  fs.writeFileSync(path.join(f.wt, 'data', 'shows.json'), '{"from":"wt"}');
  assert.equal(resolveDataRoot(f.wt), f.wt);
  f.done();
  const g = worktreeFixture('data-root-none-');
  assert.equal(resolveDataRoot(g.wt), g.wt);
  g.done();
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'data-root-plain-'));
  assert.equal(resolveDataRoot(plain), plain);
  fs.rmSync(plain, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// ── runner ──────────────────────────────────────────────────────────────────

test('runSafeChecks runs the plan and reports pass/fail per check', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-run-'));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'good.js'), 'const x = 1;\n');
  fs.writeFileSync(path.join(dir, 'scripts', 'bad.js'), 'const = ;\n');

  const results = runSafeChecks({
    cwd: dir, changedFiles: ['scripts/good.js', 'scripts/bad.js'],
    isSafeCheckCommand: () => false, tier: 3,
  });
  const byName = Object.fromEntries(results.map(r => [r.name, r]));
  assert.equal(byName['node --check scripts/good.js'].pass, true);
  assert.equal(byName['node --check scripts/bad.js'].pass, false);
  assert.ok(byName['node --check scripts/bad.js'].detail.length > 0);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// A tier-3 diff nothing can check is UNVERIFIED. It used to reach the owner
// wearing a green PASS badge with an empty check list (ship-check finding).
test('a tier-3 diff with no runnable check fails closed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-empty-'));
  const results = runSafeChecks({
    cwd: dir, changedFiles: ['scripts/lib/config.json'], isSafeCheckCommand: () => false, tier: 3, existsFn: never,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].name, 'no-checks');
  assert.equal(results[0].pass, false);
  assert.match(results[0].detail, /scripts\/lib\/config\.json/);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('an inert (docs/tests) diff is still allowed to have nothing to run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-inert-'));
  assert.deepEqual(runSafeChecks({ cwd: dir, changedFiles: ['docs/x.md', 'memory/y.md'], isSafeCheckCommand: () => false, tier: 3, existsFn: never }), []);
  assert.deepEqual(runSafeChecks({ cwd: dir, changedFiles: ['scripts/lib/config.json'], isSafeCheckCommand: () => false, tier: 1, existsFn: never }), [],
    'tier 1 is unaffected');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('runSafeChecks cleans up the throwaway HOME it created', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-home-'));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'good.js'), 'const x = 1;\n');
  // Track the exact dir(s) THIS call creates instead of counting every
  // auto-checks-home-* in the shared os.tmpdir(): other processes (parallel
  // sessions, land.js gauntlets) create and delete same-prefixed dirs
  // concurrently, which flipped a global count and false-blocked unrelated
  // landings (BRO-3929).
  const created = [];
  const realMkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = (prefix, ...rest) => {
    const p = realMkdtemp(prefix, ...rest);
    if (path.basename(String(prefix)).startsWith('auto-checks-home-')) created.push(p);
    return p;
  };
  try {
    runSafeChecks({ cwd: dir, changedFiles: ['scripts/good.js'], isSafeCheckCommand: () => false, tier: 3 });
  } finally {
    fs.mkdtempSync = realMkdtemp;
  }
  assert.ok(created.length > 0, 'runSafeChecks created a throwaway HOME (spy must see it, or this test proves nothing)');
  for (const p of created) assert.equal(fs.existsSync(p), false, `fake HOME left behind: ${p}`);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('runSafeChecks fails closed on an unsafe checkableDone instead of dropping it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-card-'));
  const results = runSafeChecks({
    cwd: dir, changedFiles: ['docs/x.md'], checkableDone: 'rm -rf /',
    isSafeCheckCommand: () => false, tier: 3,
  });
  assert.deepEqual(results, [{ name: 'card-check', pass: false, detail: 'checkableDone failed safe-form validation: rm -rf /' }]);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('runSafeChecks executes a validated card check', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-card2-'));
  fs.writeFileSync(path.join(dir, 'present.txt'), 'x');
  const results = runSafeChecks({
    cwd: dir, changedFiles: ['docs/x.md'], checkableDone: 'test -f present.txt',
    isSafeCheckCommand: () => true, tier: 1,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].pass, true);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// ── dependency rule ─────────────────────────────────────────────────────────

// Source-text assertion is unavoidable here (task #1432 audit): "this module
// has zero non-builtin dependencies" is a structural property of the source,
// not an input/output behavior reachable through autonomous-checks.js's
// public functions — there's no call you can make to observe what it
// require()d. Unlike the cmux-launch.js/dispatch-ledger incident this audit
// was triggered by, the regex here doesn't pin a specific code SHAPE (an
// exact statement form or ordering) — it enumerates every require() call
// argument generically and only fails when one resolves to something outside
// the builtins allow-list, so reordering, renaming, or reformatting actual
// require() call sites cannot break it; only adding a real new dependency
// can. Caveat (found in review): it scans raw text, not an AST, so a
// `require('...')` substring inside a comment or string literal would also
// trip it — an acceptable false-positive-toward-safety tradeoff for a file
// with no such text today, not a guarantee that literally nothing else can
// touch this test.
test('autonomous-checks.js requires node built-ins only', () => {
  const src = fs.readFileSync(new URL('./autonomous-checks.js', import.meta.url), 'utf8');
  const requires = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(m => m[1]);
  const builtins = new Set(['fs', 'os', 'path', 'child_process', 'crypto', 'util', 'v8']);
  for (const r of requires) {
    const bare = r.startsWith('node:') ? r.slice(5) : r;
    assert.ok(builtins.has(bare), `unexpected non-builtin require: ${r} (the shared runner must stay dependency-free)`);
  }
});

test('checksEnv drops a proxy URL that carries credentials (BRO-5661)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-'));
  const e = checksEnv({ env: { PATH: '/bin', HTTPS_PROXY: 'http://u:p@h:1', https_proxy: 'http://h:1', NO_PROXY: 'localhost,.local' }, home });
  assert.equal(e.HTTPS_PROXY, undefined);
  assert.equal(checksEnv({ env: { HTTPS_PROXY: 'user:secret@h:1' }, home }).HTTPS_PROXY, undefined, 'scheme-less too');
  assert.equal(e.https_proxy, 'http://h:1');
  assert.equal(e.NO_PROXY, 'localhost,.local');
});

// BRO-9244: a live-world probe (top-level scripts/verify-*, not OPT_IN) is never
// a landing check, on either route; an OPT_IN verify test and a normal test are.
test('decideChecks skips live-world verify-* probes when land injects the predicate, keeps OPT_IN and normal tests', () => {
  const exists = present('scripts/verify-foo.test.mjs', 'scripts/verify-bar.test.mjs', 'scripts/verify-feedback-requests-live.test.mjs', 'scripts/plain.test.mjs');
  const changed = ['scripts/verify-foo.test.mjs', 'scripts/verify-bar.js', 'scripts/verify-feedback-requests-live.test.mjs', 'scripts/plain.test.mjs'];
  const { isLiveWorldProbe } = require('./unit-test-collection.js');
  const col = decideChecks(changed, exists, { skipTestFile: isLiveWorldProbe }).find((c) => c.name === 'colocated-tests');
  assert.deepEqual(col.argv.slice(3), ['scripts/plain.test.mjs', 'scripts/verify-feedback-requests-live.test.mjs']);
  // No predicate injected: unchanged behaviour (every changed test runs).
  assert.equal(decideChecks(changed, exists).find((c) => c.name === 'colocated-tests').argv.length, 3 + 4);
});
