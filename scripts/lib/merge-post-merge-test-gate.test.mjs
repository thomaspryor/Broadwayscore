import { mkdtempSync as __bro8124Mk, rmSync as __bro8124Rm } from 'node:fs';
import { tmpdir as __bro8124Tmp } from 'node:os';
// BRO-8124: checkoutInUse -> hasLiveLease must not read the real
// data/audit/job-leases (live-data-lane); point it at an empty fixture dir.
if (!process.env.BSC_JOB_LEASE_ROOT) {
  process.env.BSC_JOB_LEASE_ROOT = __bro8124Mk(`${__bro8124Tmp()}/lease-fixture-`);
  const __leaseDir = process.env.BSC_JOB_LEASE_ROOT;
  process.on('exit', () => { try { __bro8124Rm(__leaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* best-effort */ } });
}
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { shouldRunTestGate, listColocatedTestFiles, runTestGate, describePreExisting, diffFailingSets, baselineCheckoutOptions, TEST_GATE_TIMEOUT_MS, TEST_GATE_MAX_TIMEOUT_MS, TEST_GATE_LOCAL_MIN_TIMEOUT_MS, TEST_GATE_CI_TIMEOUT_MS, testChildEnv, floorSummaryLine, computeTestGateTimeoutMs } = require('./merge-post-merge-test-gate.js');
const { parseTapOutput } = require('./tap-failure-parser.js');

// --- baselineCheckoutOptions: pure, no I/O (BRO-3962) ---
//
// The prod bug this guards: makeFreshCheckout()'s own default `repo` (its
// __dirname-derived DEFAULT_REPO) resolves to whatever ephemeral checkout
// this gate file happened to be loaded from — a session's own job worktree
// when invoked via merge-worktree-to-main.sh's absolute `$SCRIPT_DIR` path —
// not the stable main checkout. MERGE_TEST_GATE_REPO_DIR is how the caller
// overrides that with an explicit, stable path instead.

test('baselineCheckoutOptions: repo comes from MERGE_TEST_GATE_REPO_DIR when set', () => {
  const opts = baselineCheckoutOptions({ MERGE_TEST_GATE_REPO_DIR: '/Users/tompryor/Broadwayscore' });
  assert.equal(opts.repo, '/Users/tompryor/Broadwayscore');
  assert.equal(opts.prefix, 'merge-test-gate-baseline-');
});

test('baselineCheckoutOptions: repo is undefined (not a falsy string) when the env var is unset — falls through to makeFreshCheckout\'s own default parameter', () => {
  const opts = baselineCheckoutOptions({});
  // Strict `undefined`, not `''` or `null` — an empty/null string would NOT
  // trigger makeFreshCheckout's `repo = DEFAULT_REPO` destructuring default
  // (only a literal `undefined` does), so this exact value matters.
  assert.equal(opts.repo, undefined);
  assert.equal(typeof opts.repo, 'undefined');
});

test('baselineCheckoutOptions: handles a null/undefined env object without throwing', () => {
  assert.doesNotThrow(() => baselineCheckoutOptions(null));
  assert.doesNotThrow(() => baselineCheckoutOptions(undefined));
  assert.equal(baselineCheckoutOptions(undefined).repo, undefined);
});

test('baselineCheckoutOptions: sha comes from MERGE_TEST_GATE_BASELINE_SHA when set, null otherwise', () => {
  assert.equal(baselineCheckoutOptions({ MERGE_TEST_GATE_BASELINE_SHA: 'abc123' }).sha, 'abc123');
  assert.equal(baselineCheckoutOptions({}).sha, null);
});

test('baselineCheckoutOptions: both env vars together, independent of each other', () => {
  const opts = baselineCheckoutOptions({
    MERGE_TEST_GATE_BASELINE_SHA: 'deadbeef',
    MERGE_TEST_GATE_REPO_DIR: '/tmp/some-repo',
  });
  assert.deepEqual(opts, { prefix: 'merge-test-gate-baseline-', sha: 'deadbeef', repo: '/tmp/some-repo' });
});

// --- shouldRunTestGate: pure decision, no I/O ---

test('shouldRunTestGate: true when a scripts/lib/ file changed', () => {
  assert.equal(shouldRunTestGate(['scripts/lib/foo.js', 'src/app.tsx']), true);
});

test('shouldRunTestGate: true for a top-level scripts/ file too (BRO-3063 — arming is not scripts/lib/-only)', () => {
  // scripts/other.js is a top-level scripts/ file, not scripts/lib/ — it used
  // to leave the gate unarmed entirely (BRO-3060's exact shape). Widened
  // arming means this is now true; src/app.tsx alone still isn't.
  assert.equal(shouldRunTestGate(['scripts/other.js', 'src/app.tsx']), true);
});

test('shouldRunTestGate: false when nothing under scripts/ or .github/workflows/ changed', () => {
  assert.equal(shouldRunTestGate(['src/app.tsx', 'README.md']), false);
});

test('shouldRunTestGate: false on empty/undefined input', () => {
  assert.equal(shouldRunTestGate([]), false);
  assert.equal(shouldRunTestGate(undefined), false);
});

// --- Scratch-tree fixtures: seed a real scripts/lib/ dir with colocated
// tests so runTestGate exercises the real listColocatedTestFiles() + a real
// `node --test` spawn, not a mocked exec. This is the closest a fast unit
// test can get to "seed a deliberate contract violation on a scratch branch"
// without actually driving git — the acceptance criteria's real end-to-end
// check (a scratch branch + merge-worktree-to-main.sh) was run separately by
// hand; see the card. ---

const scratchRepos = [];
after(() => {
  for (const dir of scratchRepos) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
function makeScratchRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-test-gate-'));
  scratchRepos.push(dir);
  fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  return dir;
}

function writePassingTest(dir, name = 'contract.test.mjs') {
  fs.writeFileSync(
    path.join(dir, 'scripts', 'lib', name),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => { assert.equal(1, 1); });\n"
  );
}

function writeFailingTest(dir, name = 'contract.test.mjs') {
  fs.writeFileSync(
    path.join(dir, 'scripts', 'lib', name),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('every skip reason is classified', () => { assert.equal(1, 2, 'semantic collision: unclassified skip reason'); });\n"
  );
}

// --- listColocatedTestFiles ---

test('listColocatedTestFiles: finds *.test.mjs under scripts/lib/', () => {
  const dir = makeScratchRepo();
  writePassingTest(dir, 'a.test.mjs');
  writePassingTest(dir, 'b.test.mjs');
  fs.writeFileSync(path.join(dir, 'scripts', 'lib', 'not-a-test.js'), 'module.exports = {};\n');
  const found = listColocatedTestFiles(dir);
  assert.deepEqual(found.sort(), [path.join('scripts', 'lib', 'a.test.mjs'), path.join('scripts', 'lib', 'b.test.mjs')]);
});

test('listColocatedTestFiles: empty array when scripts/lib/ has no test files', () => {
  const dir = makeScratchRepo();
  assert.deepEqual(listColocatedTestFiles(dir), []);
});

test('listColocatedTestFiles: empty array when scripts/lib/ does not exist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-test-gate-empty-'));
  assert.deepEqual(listColocatedTestFiles(dir), []);
});

// --- runTestGate: the two acceptance-criteria scenarios ---

test('runTestGate: a merged tree whose colocated test FAILS causes the gate to refuse', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  const result = runTestGate({ cwd: dir, changedFiles: ['scripts/lib/review-file-writer.js'] });
  assert.equal(result.ran, true);
  assert.equal(result.passed, false);
  assert.match(result.output, /every skip reason is classified/);
});

test('runTestGate: a passing merged tree proceeds', () => {
  const dir = makeScratchRepo();
  writePassingTest(dir);
  const result = runTestGate({ cwd: dir, changedFiles: ['scripts/lib/review-file-writer.js'] });
  assert.equal(result.ran, true);
  assert.equal(result.passed, true);
});

test('runTestGate: skips (passed=true, ran=false) when no scripts/lib/ file changed', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir); // present but irrelevant — nothing under scripts/lib/ changed
  const result = runTestGate({ cwd: dir, changedFiles: ['src/app.tsx'] });
  assert.equal(result.ran, false);
  assert.equal(result.passed, true);
});

test('runTestGate: skips (passed=true, ran=false) when scripts/lib/ changed but no colocated test exists yet', () => {
  const dir = makeScratchRepo();
  const result = runTestGate({ cwd: dir, changedFiles: ['scripts/lib/brand-new-helper.js'] });
  assert.equal(result.ran, false);
  assert.equal(result.passed, true);
});

test('runTestGate: injectable execFn is not called when the gate does not apply', () => {
  const dir = makeScratchRepo();
  let called = false;
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['src/app.tsx'],
    execFn: () => {
      called = true;
      return { status: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(called, false);
  assert.equal(result.passed, true);
});

// --- CLI end-to-end: real spawn, real exit code (proves "non-zero, no push"
// is actually enforceable from the shell caller's perspective) ---

const CLI_PATH = path.join(__dirname, 'merge-post-merge-test-gate.js');

test('CLI: exits non-zero when the merged tree fails a colocated test', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  // MERGE_TEST_GATE_SKIP_BASELINE=1: this test targets the base pass/fail exit
  // contract, not baseline-diff behavior (covered separately below) — without
  // the kill switch, CLI_PATH is the REAL scripts/lib/merge-post-merge-test-gate.js,
  // so its lazy require('./acceptance-check-core.js') would resolve to the
  // REAL module and attempt a real network `git fetch` against this repo.
  const proc = spawnSync(process.execPath, [CLI_PATH], {
    cwd: dir,
    input: 'scripts/lib/review-file-writer.js\n',
    encoding: 'utf8',
    env: { ...process.env, MERGE_TEST_GATE_SKIP_BASELINE: '1' },
  });
  assert.notEqual(proc.status, 0);
});


test('CLI: exits 0 when the merged tree passes', () => {
  const dir = makeScratchRepo();
  writePassingTest(dir);
  const proc = spawnSync(process.execPath, [CLI_PATH], {
    cwd: dir,
    input: 'scripts/lib/review-file-writer.js\n',
    encoding: 'utf8',
  });
  assert.equal(proc.status, 0);
});

test('CLI: exits 0 when nothing under scripts/lib/ changed', () => {
  const dir = makeScratchRepo();
  const proc = spawnSync(process.execPath, [CLI_PATH], {
    cwd: dir,
    input: 'src/app.tsx\n',
    encoding: 'utf8',
  });
  assert.equal(proc.status, 0);
});

// --- diffFailingSets: the pure unit the acceptance criteria's "two fixture
// failing-sets" test targets directly (card #1433) ---

// BRO-4812 review: on an already-stale main the validator fails with the same
// key either way; further graph drift must still read as NEW.
test('diffFailingSets: dependency-validator drift on a stale main is NEW, unchanged staleness is pre-existing', () => {
  const file = path.join('scripts', 'validate-workflow-dependencies.test.mjs');
  const key = `${file}::DEPENDENCIES.md covers the current graph`;
  const fail = (graph) => ({ file, payload: `DEPENDENCIES.md stale: committed fingerprint e39292afac5a5f88, current graph ${graph}\n` });
  const base = new Map([[key, fail('aaaaaaaaaaaaaaaa')]]);
  assert.equal(diffFailingSets(base, new Map([[key, fail('bbbbbbbbbbbbbbbb')]])).newFailures.length, 1);
  assert.equal(diffFailingSets(base, new Map([[key, fail('aaaaaaaaaaaaaaaa')]])).preExisting.length, 1);
});

test('diffFailingSets: a NEW failure not in the baseline set is reported as new', () => {
  const baseline = new Map([['a.test.mjs::old', { file: 'a.test.mjs', name: 'old' }]]);
  const merged = new Map([
    ['a.test.mjs::old', { file: 'a.test.mjs', name: 'old' }],
    ['b.test.mjs::brand-new', { file: 'b.test.mjs', name: 'brand-new' }],
  ]);
  const { newFailures, preExisting } = diffFailingSets(baseline, merged);
  assert.deepEqual(newFailures, [{ file: 'b.test.mjs', name: 'brand-new' }]);
  assert.deepEqual(preExisting, [{ file: 'a.test.mjs', name: 'old' }]);
});

test('diffFailingSets: an unlocated (?::) merged failure is ALWAYS new, even if baseline has an unlocated failure sharing the same title', () => {
  // Codex adversarial review (card #1433): two DIFFERENT unlocated failures
  // with the same title collapse to the same `?::<name>` key across two
  // separate process runs — matching them against baseline would let a
  // genuinely new failure silently read as pre-existing.
  const key = '?::cleanup';
  const baseline = new Map([[key, { file: '?', name: 'cleanup' }]]);
  const merged = new Map([[key, { file: '?', name: 'cleanup' }]]);
  const { newFailures, preExisting } = diffFailingSets(baseline, merged);
  assert.deepEqual(newFailures, [{ file: '?', name: 'cleanup' }]);
  assert.deepEqual(preExisting, []);
});

test('diffFailingSets: a failure present in BOTH sets is pre-existing, not new', () => {
  const key = 'a.test.mjs::flaky';
  const value = { file: 'a.test.mjs', name: 'flaky' };
  const baseline = new Map([[key, value]]);
  const merged = new Map([[key, value]]);
  const { newFailures, preExisting } = diffFailingSets(baseline, merged);
  assert.deepEqual(newFailures, []);
  assert.deepEqual(preExisting, [value]);
});

test('diffFailingSets: a failure fixed in the merged tree (present in baseline only) is absent from both lists', () => {
  const baseline = new Map([['a.test.mjs::now-fixed', { file: 'a.test.mjs', name: 'now-fixed' }]]);
  const merged = new Map();
  const { newFailures, preExisting } = diffFailingSets(baseline, merged);
  assert.deepEqual(newFailures, []);
  assert.deepEqual(preExisting, []);
});

test('diffFailingSets: empty baseline and empty merged sets produce empty results', () => {
  const { newFailures, preExisting } = diffFailingSets(new Map(), new Map());
  assert.deepEqual(newFailures, []);
  assert.deepEqual(preExisting, []);
});

// --- runTestGate baseline mode: the acceptance criteria's two end-to-end
// scenarios, using a real (but tiny/fast) `node --test` spawn against scratch
// repos and an INJECTED makeBaselineCheckout/removeBaselineCheckout — never
// touches real git or network. ---

test('runTestGate baseline mode: a branch that ADDS a new failure is still blocked', () => {
  const baselineDir = makeScratchRepo();
  writeFailingTest(baselineDir, 'old.test.mjs'); // pre-existing, already red on "origin/main"

  const mergedDir = makeScratchRepo();
  writeFailingTest(mergedDir, 'old.test.mjs'); // same pre-existing failure, unchanged
  writeFailingTest(mergedDir, 'new.test.mjs'); // this branch's own new failure

  let removed = null;
  const result = runTestGate({
    cwd: mergedDir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    makeBaselineCheckout: () => ({ dir: baselineDir, prepared: true }),
    removeBaselineCheckout: (co) => { removed = co; },
  });

  assert.equal(result.passed, false);
  assert.match(result.output, /NEW since origin\/main/);
  assert.match(result.output, /new\.test\.mjs::every skip reason is classified/);
  assert.match(result.output, /pre-existing on origin\/main/);
  assert.match(result.output, /old\.test\.mjs::every skip reason is classified/);
  assert.equal(removed.dir, baselineDir);
});

// BRO-8110: a corpus test already red on origin/main (it reads the gitignored
// data/review-texts) skipped green in the corpus-less baseline checkout and so
// read as NEW, blocking every local land. Tests honouring REVIEW_TEXTS_DIR now
// read the merged corpus on the baseline too; tests that do not are never
// waived (a waiver let real regressions through, ship-check review).
function corpusTestSrc(live, { corpusFree = false, passes = false } = {}) {
  const body = corpusFree
    // A test in a live file that never reads the corpus: runs in both trees.
    ? (passes ? "  assert.ok(true);\n" : "  assert.equal(1, 2, 'code regression');\n")
    : "  const dir = path.join(process.cwd(), 'data', 'corpus');\n  if (!fs.existsSync(dir)) { t.skip('no corpus'); return; }\n  assert.equal(fs.readdirSync(dir).length, 0, 'mexodus auto-cleared');\n";
  return (live ? '// LIVE-DATA-LANE: reads data/corpus\n' : '')
    + "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport path from 'node:path';\n"
    + "test('corpus: no auto-clear over an ensemble verdict', (t) => {\n" + body + "});\n";
}
function corpusTrees({ live = true, inBaseline = true, corpus = true, baselineLive = live, corpusFree = false } = {}) {
  const mk = (withTest, isLive, opts) => {
    const d = makeScratchRepo();
    spawnSync('git', ['init', '-q'], { cwd: d });
    fs.writeFileSync(path.join(d, '.gitignore'), '/data/corpus\n');
    if (withTest) fs.writeFileSync(path.join(d, 'scripts', 'lib', 'corpus.test.mjs'), corpusTestSrc(isLive, opts));
    return d;
  };
  const baselineDir = mk(inBaseline, baselineLive, { corpusFree, passes: true });
  const mergedDir = mk(true, live, { corpusFree, passes: false });
  fs.mkdirSync(path.join(mergedDir, 'data', 'corpus'), { recursive: true });
  fs.writeFileSync(path.join(mergedDir, 'data', 'corpus', 'bad.json'), '{}');
  if (!corpus) {
    // Same data on both sides (land.yml's case): the baseline has the dir too.
    fs.mkdirSync(path.join(baselineDir, 'data', 'corpus'), { recursive: true });
    fs.writeFileSync(path.join(baselineDir, 'data', 'corpus', 'bad.json'), '{}');
  }
  const result = runTestGate({
    cwd: mergedDir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    makeBaselineCheckout: () => ({ dir: baselineDir, prepared: true }),
    removeBaselineCheckout: () => {},
  });
  return { result, baselineDir };
}
test('runTestGate (BRO-8110 review): a corpus test that ignores REVIEW_TEXTS_DIR is not waived, even LIVE-DATA-LANE (it blocks)', () => {
  const { result, baselineDir } = corpusTrees();
  assert.equal(result.passed, false, result.output);
  assert.match(result.output, /NEW since origin\/main/);
  assert.equal(fs.existsSync(path.join(baselineDir, 'data', 'corpus')), false, 'nothing is linked into the baseline');
});
test('runTestGate (BRO-8110): the same failure in a NON-live file still blocks as NEW', () => {
  const { result } = corpusTrees({ live: false });
  assert.equal(result.passed, false);
  assert.match(result.output, /NEW since origin\/main/);
});
test('runTestGate (BRO-8110): a live test the branch adds (absent from the baseline) still blocks', () => {
  const { result } = corpusTrees({ inBaseline: false });
  assert.equal(result.passed, false);
  assert.match(result.output, /NEW since origin\/main/);
});
test('runTestGate (BRO-8110 review): a branch that ADDS the LIVE-DATA-LANE header to an existing test cannot exempt its failure', () => {
  const { result } = corpusTrees({ live: true, baselineLive: false });
  assert.equal(result.passed, false, result.output);
  assert.match(result.output, /NEW since origin\/main/);
});
test('runTestGate (BRO-8110 review): a live-file test the baseline RAN (not skipped) still blocks when it regresses', () => {
  const { result } = corpusTrees({ corpusFree: true });
  assert.equal(result.passed, false, result.output);
  assert.match(result.output, /NEW since origin\/main/);
  assert.doesNotMatch(result.output, /NOT judged here/);
});
// Corpus tests honouring REVIEW_TEXTS_DIR (autoclear-vs-ensemble does) are
// run on the baseline against the merged tree's corpus, so they are judged:
// a pre-existing corpus failure reads pre-existing, a code regression blocks.
function bridgedTrees({ baselineAssert, mergedAssert, mergedFiles = ['mexodus.json'], envDir = null }) {
  const src = (assertLine) => '// LIVE-DATA-LANE: reads data/review-texts\n'
    + "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport path from 'node:path';\n"
    + "const DIR = process.env.REVIEW_TEXTS_DIR || path.join(process.cwd(), 'data', 'review-texts');\n"
    + "test('corpus: autoclear', (t) => {\n  if (!fs.existsSync(DIR)) { t.skip('no corpus'); return; }\n  const n = fs.readdirSync(DIR).length;\n  " + assertLine + "\n});\n";
  const mk = (assertLine) => {
    const d = makeScratchRepo();
    spawnSync('git', ['init', '-q'], { cwd: d });
    fs.writeFileSync(path.join(d, '.gitignore'), '/data/review-texts\n');
    fs.writeFileSync(path.join(d, 'scripts', 'lib', 'corpus.test.mjs'), src(assertLine));
    return d;
  };
  const baselineDir = mk(baselineAssert);
  const mergedDir = mk(mergedAssert);
  fs.mkdirSync(path.join(mergedDir, 'data', 'review-texts'), { recursive: true });
  for (const f of mergedFiles) fs.writeFileSync(path.join(mergedDir, 'data', 'review-texts', f), '{}');
  const { REVIEW_TEXTS_DIR: _drop, ...env } = process.env;
  if (envDir) env.REVIEW_TEXTS_DIR = envDir;
  const saved = process.env.REVIEW_TEXTS_DIR;
  delete process.env.REVIEW_TEXTS_DIR;
  try {
    return runTestGate({
      cwd: mergedDir, env,
      changedFiles: ['scripts/lib/review-file-writer.js'],
      makeBaselineCheckout: () => ({ dir: baselineDir, prepared: true }),
      removeBaselineCheckout: () => {},
    });
  } finally { if (saved !== undefined) process.env.REVIEW_TEXTS_DIR = saved; }
}
test('runTestGate (BRO-8110): a REVIEW_TEXTS_DIR corpus failure already on origin/main reads pre-existing (baseline sees the same corpus)', () => {
  const result = bridgedTrees({ baselineAssert: "assert.equal(n, 0, 'auto-cleared');", mergedAssert: "assert.equal(n, 0, 'auto-cleared');" });
  assert.equal(result.passed, true, result.output);
  assert.match(result.output, /pre-existing on origin\/main/);
  assert.doesNotMatch(result.output, /NOT judged here/);
});
test('runTestGate (BRO-8110): a code regression in a REVIEW_TEXTS_DIR corpus test still blocks', () => {
  const result = bridgedTrees({ baselineAssert: "assert.ok(n >= 0);", mergedAssert: "assert.equal(n, 0, 'regressed');" });
  assert.equal(result.passed, false);
  assert.match(result.output, /NEW since origin\/main/);
});
test('runTestGate (BRO-8110 review): MORE violations in an already-red corpus assertion still block (payload compared)', () => {
  // Mirrors autoclear-vs-ensemble.test.mjs: violations listed in the message, one per line.
  const check = (keep) => `const v = fs.readdirSync(DIR).filter((f) => ${keep}); assert.deepEqual(v, [], v.length + ' violation(s)\\n' + v.join('\\n'));`;
  const listing = check("f !== 'ok.json'");
  // Baseline code tolerates 'new.json'; the branch stops tolerating it, so the
  // same-named assertion now lists one more violation than on origin/main.
  const result = bridgedTrees({
    baselineAssert: check("f !== 'ok.json' && f !== 'new.json'"),
    mergedAssert: listing,
    mergedFiles: ['ok.json', 'mexodus.json', 'new.json'],
  });
  assert.equal(result.passed, false, result.output);
  assert.match(result.output, /NEW since origin\/main/);
});
test('runTestGate (BRO-8110 review): a relative REVIEW_TEXTS_DIR is resolved once so both runs read the same corpus', () => {
  const result = bridgedTrees({ baselineAssert: "assert.equal(n, 0, 'auto-cleared');", mergedAssert: "assert.equal(n, 0, 'auto-cleared');", envDir: 'data/review-texts' });
  assert.equal(result.passed, true, result.output);
  assert.match(result.output, /pre-existing on origin\/main/);
});
test('runTestGate (BRO-8110): with the same data on both sides (land.yml) a live failure is judged as before', () => {
  const { result } = corpusTrees({ corpus: false });
  assert.doesNotMatch(result.output, /NOT judged here/);
  assert.match(result.output, /pre-existing on origin\/main/);
});

// BRO-4812 Codex review: a run killed mid-way (spawn timeout) that parsed only
// pre-existing failures must not pass — the tests after the kill never ran.
test('runTestGate baseline mode: a merged run killed by a signal blocks even when every parsed failure is pre-existing', () => {
  const baselineDir = makeScratchRepo();
  writeFailingTest(baselineDir, 'old.test.mjs');
  const mergedDir = makeScratchRepo();
  writeFailingTest(mergedDir, 'old.test.mjs');
  let baselineConsulted = false;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = runTestGate({
    cwd: mergedDir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    // Real TAP output, then report the child as killed (what spawnSync's
    // timeout produces): status null + SIGTERM.
    execFn: (cwd, files) => ({
      ...spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd, encoding: 'utf8', env }),
      status: null,
      signal: 'SIGTERM',
    }),
    makeBaselineCheckout: () => { baselineConsulted = true; return { dir: baselineDir, prepared: true }; },
    removeBaselineCheckout: () => {},
    retryUnparseable: false,
  });
  assert.equal(result.passed, false);
  assert.match(result.reason, /killed before finishing/);
  assert.equal(baselineConsulted, false);
});

test('runTestGate baseline mode: a branch that merely does not fix a pre-existing failure is NOT blocked, but warns loudly', () => {
  const baselineDir = makeScratchRepo();
  writeFailingTest(baselineDir, 'old.test.mjs');

  const mergedDir = makeScratchRepo();
  writeFailingTest(mergedDir, 'old.test.mjs'); // identical pre-existing failure, nothing new

  const result = runTestGate({
    cwd: mergedDir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    makeBaselineCheckout: () => ({ dir: baselineDir, prepared: true }),
    removeBaselineCheckout: () => {},
  });

  assert.equal(result.passed, true);
  assert.match(result.output, /pre-existing on origin\/main/);
  assert.match(result.reason, /0 new, 1 pre-existing/);
  // BRO-7947/8094: the baseline-path pass names merged-run and total wall time
  // plus the per-run cap, so floor duration is visible on every landing.
  assert.match(result.reason, /\(merged \d+s, total \d+s, cap \d+s per run\) vs origin\/main baseline: /);
  assert.equal(floorSummaryLine(`post-merge test floor: passed (${result.reason})\n`), `passed (${result.reason})`);
});

test('runTestGate baseline mode: a passing merged tree never invokes makeBaselineCheckout (zero cost on the clean path)', () => {
  const dir = makeScratchRepo();
  writePassingTest(dir);
  let called = false;
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    makeBaselineCheckout: () => { called = true; return { dir, prepared: true }; },
    removeBaselineCheckout: () => {},
  });
  assert.equal(called, false);
  assert.equal(result.passed, true);
});

test('runTestGate baseline mode: a baseline checkout that throws fails SAFE — blocks like the pre-#1433 behavior, not silently passed through', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    makeBaselineCheckout: () => { throw new Error('worktree add failed: lock contended'); },
    removeBaselineCheckout: () => {},
  });
  assert.equal(result.passed, false);
  assert.match(result.output, /could not build an origin\/main baseline/);
  assert.match(result.output, /worktree add failed: lock contended/);
});

test('runTestGate baseline mode: an UNPREPARED baseline checkout (missing node_modules) fails SAFE instead of trusting a masked-environment result', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    // prepared:false — same shape acceptance-check-core.js's makeFreshCheckout
    // returns when node_modules linking failed. If this were trusted as a
    // real baseline (e.g. treated as "zero baseline failures"), EVERY merged
    // failure would misread as "new" or worse, a masked require() failure in
    // the baseline run could misread as "everything's pre-existing" — the
    // opposite of fail-safe. Must block, same as the throw case above.
    makeBaselineCheckout: () => ({ dir, prepared: false }),
    removeBaselineCheckout: () => {},
  });
  assert.equal(result.passed, false);
  assert.match(result.output, /could not build an origin\/main baseline/);
  assert.match(result.output, /unprepared/);
});

test('runTestGate: merged run exits non-zero but parses ZERO failures (crash/syntax-error, not an assertion failure) fails SAFE and never attempts a baseline', () => {
  // Codex adversarial review (card #1433): a nonzero exit with nothing
  // parseable (crash before any test ran, unsupported reporter, timeout)
  // must not silently diff to "0 new failures" and pass.
  const dir = makeScratchRepo();
  writeFailingTest(dir); // gives listColocatedTestFiles a file to find; execFn below is mocked, so its content is irrelevant
  let baselineCalled = false;
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    execFn: () => ({ status: 1, stdout: 'FATAL ERROR: JavaScript heap out of memory\n', stderr: '' }),
    makeBaselineCheckout: () => { baselineCalled = true; return { dir, prepared: true }; },
    removeBaselineCheckout: () => {},
  });
  assert.equal(result.passed, false);
  assert.equal(baselineCalled, false, 'must not spend a baseline checkout on an unparseable merged run');
  assert.match(result.output, /no individual test failure could be parsed/);
});

// BRO-2874. The gate's `reason` is the ONLY line an operator reads when
// scripts/merge-worktree-to-main.sh dies, and it used to report `status=null`
// for every spawn-layer failure — discarding `result.error`, the one field that
// names the real cause. Four field reproductions blamed "a NEW-since-origin/main
// colocated test failure" for runs where the tree was clean and the CHILD died.
// Mutating the source proves each conjunct: dropping the `signal` push fails the
// SIGTERM assertion, dropping the `error` push fails the ENOBUFS assertions in
// BOTH the baseline and skip-baseline tests, and reverting describeExit at the
// skip-baseline return fails only the fourth test.
// Regression guard, NOT a proof of the BRO-2874 change: the pre-fix code
// interpolated `status=${result.status}` and would have passed this too. It
// exists so that a later refactor of describeExit cannot drop the status from
// the baseline-path call site. The three tests below it are the ones that fail
// against pre-fix code.
test('runTestGate: a child that exits non-zero with unparseable output names its real exit status (BRO-2874 status=7)', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    execFn: () => ({ status: 7, stdout: '', stderr: 'Segmentation fault\n' }),
    makeBaselineCheckout: () => ({ dir, prepared: true }),
    removeBaselineCheckout: () => {},
  });
  assert.equal(result.passed, false);
  assert.match(result.reason, /status=7/);
});

test('runTestGate: a spawn-layer failure names the errno and the signal instead of "status=null" (BRO-2874)', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    execFn: () => ({
      status: null,
      signal: 'SIGTERM',
      error: Object.assign(new Error('spawnSync node ENOBUFS'), { code: 'ENOBUFS' }),
      stdout: '',
      stderr: '',
    }),
    makeBaselineCheckout: () => ({ dir, prepared: true }),
    removeBaselineCheckout: () => {},
  });
  assert.equal(result.passed, false);
  assert.match(result.reason, /ENOBUFS/, 'the errno must survive into the reason — it was discarded before BRO-2874');
  assert.match(result.reason, /SIGTERM/, 'a timeout kill must be named, not reported as status=null');
});

test('runTestGate: repeated timeouts block after one retry, and the kill is named (BRO-10404)', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  let spawns = 0;
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    env: { MERGE_TEST_GATE_NO_LOAD_SCALING: '1' },
    execFn: () => {
      spawns++;
      return { status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '' };
    },
    makeBaselineCheckout: () => ({ dir, prepared: true }),
    removeBaselineCheckout: () => {},
  });
  assert.equal(spawns, 2, 'a timeout gets one bounded retry');
  assert.equal(result.passed, false);
  assert.match(result.reason, /killed before finishing/);
  assert.match(result.reason, /2 runs/);
});

test('the Land job cap (BRO-6184, BRO-8027): above the 8 min that killed runner merged runs, and the outer land cap covers merged + baseline at that cap', () => {
  assert.equal(TEST_GATE_TIMEOUT_MS, 8 * 60 * 1000);
  assert.ok(TEST_GATE_CI_TIMEOUT_MS > TEST_GATE_TIMEOUT_MS, 'the Land job needs headroom over the 8 min that was killing it');
  const land = require('node:fs').readFileSync(new URL('./land-branch.js', import.meta.url), 'utf8');
  const outer = Number(/MERGED_TREE_TIMEOUT_MS = (\d+) \* 60 \* 1000/.exec(land)[1]) * 60 * 1000;
  assert.ok(outer >= 2 * TEST_GATE_CI_TIMEOUT_MS + 2 * 60 * 1000, 'outer land cap must cover a merged and a baseline spawn at the cap the Land job really uses');
  assert.ok(outer >= 3 * TEST_GATE_TIMEOUT_MS + 2 * 60 * 1000, 'and merged + retry + baseline at the 8 min fallback cap (defaultExec only; real spawns get 12-14 min)');
  // The slowest of four single-spawn full runs on the Land runner (1855 files):
  // 10m20s (run 44973627187), 10m43s (44980329472), 10m45s and 11m2s (both in
  // 44947806474). The first BRO-8027 cap, 12 min, sat 9% above it; 14 min sits
  // 27% above. Three spawns at this time (about 33 min) get the outer kill.
  const MEASURED_CI_SPAWN_MS = 662 * 1000;
  assert.ok(TEST_GATE_CI_TIMEOUT_MS >= 1.25 * MEASURED_CI_SPAWN_MS, 'the Land job cap needs a quarter of headroom over the measured spawn: a kill blocks a whole merge train');
  // One attempt = this suite + the build; land-branch.js budgets it against the deadman.
  const deadline = Number(/DEFAULT_LAND_DEADLINE_MS = (\d+) \* 60 \* 1000/.exec(land)[1]);
  assert.ok(outer / 60000 + 20 <= deadline, 'a longer outer cap needs the deadman maths in land.yml and DEFAULT_LAND_DEADLINE_MS raised with it');
});

test('BRO-8027 testChildEnv: the gate never hands its own knobs to the tests it runs', () => {
  const input = { PATH: '/bin', HOME: '/h', NODE_TEST_CONTEXT: 'child-v8', MERGE_TEST_GATE_NO_LOAD_SCALING: '1', MERGE_TEST_GATE_BASELINE_SHA: 'abc', MERGE_TEST_GATE_ONLY_LISTED: '1', MERGE_TEST_GATE_TIMEOUT_MS: '90000', MERGE_TEST_GATE_FUTURE_KNOB: 'x', MERGE_OTHER: 'kept' };
  const frozen = JSON.stringify(input);
  const out = testChildEnv(input);
  assert.deepEqual(out, { PATH: '/bin', HOME: '/h', MERGE_OTHER: 'kept' });
  assert.equal(JSON.stringify(input), frozen, 'input must not be mutated');
  assert.deepEqual(testChildEnv({}), {});
});

test('BRO-8027 CLI under the Land job env: a test that reads the gate knobs from its environment sees none', () => {
  // The real leak: land-branch.js runs the gate with MERGE_TEST_GATE_NO_LOAD_SCALING=1
  // and a test that read the cap from process.env went red on merged AND
  // baseline, so every full re-check ran the whole suite twice.
  const dir = makeScratchRepo();
  fs.writeFileSync(path.join(dir, 'scripts', 'lib', 'contract.test.mjs'),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('sees no gate knob', () => { assert.deepEqual(Object.keys(process.env).filter(k => k.startsWith('MERGE_TEST_GATE_')), []); });\n");
  const proc = spawnSync(process.execPath, [CLI_PATH], {
    cwd: dir,
    input: 'scripts/lib/review-file-writer.js\n',
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, MERGE_TEST_GATE_NO_LOAD_SCALING: '1', MERGE_TEST_GATE_SKIP_BASELINE: '1', MERGE_TEST_GATE_BASELINE_SHA: 'not-a-sha' },
  });
  assert.equal(proc.status, 0, `${proc.stdout}\n${proc.stderr}`);
  assert.match(floorSummaryLine(proc.stdout), /^passed \(/);
});

test('BRO-8027 floorSummaryLine: finds the verdict after notes that end without a newline', () => {
  assert.equal(floorSummaryLine('TAP version 13\nok 1 - a\npost-merge test floor: passed (ran 3 file(s) in 412s (cap 720s))\n'), 'passed (ran 3 file(s) in 412s (cap 720s))');
  const preExisting = `${describePreExisting(['scripts/lib/x.test.mjs::some test'])}\npost-merge test floor: passed (ran 9 file(s) vs origin/main baseline: 0 new, 1 pre-existing)\n`;
  assert.equal(floorSummaryLine(preExisting), 'passed (ran 9 file(s) vs origin/main baseline: 0 new, 1 pre-existing)');
  assert.equal(floorSummaryLine('post-merge test floor: skipped (no test files found)\n'), 'skipped (no test files found)');
  // glued onto the previous line (the pre-fix CLI output): not a verdict line
  assert.equal(floorSummaryLine('    - a::bpost-merge test floor: passed (x)\n'), null);
  assert.equal(floorSummaryLine(''), null);
  assert.equal(floorSummaryLine(null), null);
});

test('runTestGate: status 0 cannot clear a spawn error or signal (BRO-10404)', () => {
  // A killed child can report status 0. Its spawn error still means the run
  // did not finish, so it cannot be trusted as a passing test result.
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    execFn: () => ({
      status: 0,
      signal: 'SIGTERM',
      error: Object.assign(new Error('spawnSync node ENOBUFS'), { code: 'ENOBUFS' }),
      stdout: '',
      stderr: '',
    }),
    makeBaselineCheckout: () => ({ dir, prepared: true }),
    removeBaselineCheckout: () => {},
  });
  assert.equal(result.passed, false, 'a spawn error or signal must still block');
});

test('runTestGate with baseline DISABLED (MERGE_TEST_GATE_SKIP_BASELINE=1) still names the real cause — the escape hatch the die text recommends must not be worse (BRO-2874)', () => {
  // This return is the one the original fix missed: it reported `ran N file(s):`
  // followed by every selected filename, with no exit detail at all.
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    execFn: () => ({
      status: null,
      signal: 'SIGTERM',
      error: Object.assign(new Error('spawnSync node ENOBUFS'), { code: 'ENOBUFS' }),
      stdout: '',
      stderr: '',
    }),
    makeBaselineCheckout: null,
    removeBaselineCheckout: () => {},
  });
  assert.equal(result.passed, false);
  assert.match(result.reason, /ENOBUFS/);
  assert.match(result.reason, /SIGTERM/);
});

test('runTestGate baseline mode: a baseline run that exits non-zero with ZERO parsed failures (crash) is treated as baseline-unavailable, not "zero pre-existing failures" — fails SAFE', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir); // needs a real .test.mjs file so listColocatedTestFiles doesn't short-circuit; execFn below is mocked
  const baselineDir = makeScratchRepo();
  writeFailingTest(baselineDir); // needs a real .test.mjs file so listColocatedTestFiles doesn't short-circuit and skip calling execFn for the baseline run
  const mergedTap =
    "TAP version 13\nnot ok 1 - a real failure\n  ---\n  location: '" +
    dir +
    "/scripts/lib/contract.test.mjs:5:1'\n  ...\n# tests 1\n# fail 1\n";
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    execFn: (execCwd) => {
      if (execCwd === dir) return { status: 1, stdout: mergedTap, stderr: '' };
      // baseline: crashed before producing any parseable TAP failure
      return { status: 1, stdout: 'FATAL ERROR: JavaScript heap out of memory\n', stderr: '' };
    },
    makeBaselineCheckout: () => ({ dir: baselineDir, prepared: true }),
    removeBaselineCheckout: () => {},
  });
  assert.equal(result.passed, false);
  assert.match(result.output, /could not build an origin\/main baseline/);
  assert.match(result.output, /cannot trust it as "zero pre-existing failures"/);
});

// --- BRO-2785: .github/workflows/** is a covered change class ---
//
// Before this, a diff touching ONLY .github/workflows/** selected zero test
// files, so runTestGate returned {ran:false, passed:true} and the integration
// script printed a clean green. A 504-char line then reddened main against
// tests/unit/workflow-line-length.test.mjs, with CI on main as the first
// signal. These tests pin the whole chain: the predicate, the discovery, the
// merged/baseline set alignment, and the end-to-end "it actually runs".

const {
  touchesLib,
  touchesWorkflows,
  touchesScripts,
  correspondingUnitTestPath,
  listCorrespondingUnitTestFiles,
  correspondingTestPaths,
  listManifestTestFiles,
  NodeBatchUnavailableError,
  mentionsWorkflowsDir,
  listWorkflowGuardTestFiles,
  selectTestFiles,
  REQUIRED_WORKFLOW_GUARDS,
  EXCLUDED_WORKFLOW_GUARDS,
} = require('./merge-post-merge-test-gate.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

// The reason REQUIRED_WORKFLOW_GUARDS exists: workflow-line-length.test.mjs
// builds its path from separate '.github' + 'workflows' path.join() segments,
// so the only contiguous ".github/workflows" in that file is its test TITLE.
// Content discovery matches it by accident. If someone rewords the title, a
// discovery-only gate would silently stop running the exact guard BRO-2785 is
// about — invisible non-execution, the same failure class as the original bug.
test('REQUIRED_WORKFLOW_GUARDS: every listed guard exists in the repo', () => {
  for (const rel of REQUIRED_WORKFLOW_GUARDS) {
    assert.ok(
      fs.existsSync(path.join(REPO_ROOT, rel)),
      `${rel} is pinned as a required workflow guard but is missing — it was renamed or deleted, and the floor would silently stop running it`
    );
  }
});

test('REQUIRED_WORKFLOW_GUARDS: the line-length guard is selected even when its content never mentions the workflows dir', () => {
  const dir = makeScratchRepo();
  const unitDir = path.join(dir, 'tests', 'unit');
  fs.mkdirSync(unitDir, { recursive: true });
  // Deliberately contains NO ".github/workflows" substring — this is the file
  // as it would look after an innocuous title reword.
  fs.writeFileSync(
    path.join(unitDir, 'workflow-line-length.test.mjs'),
    "import { test } from 'node:test';\ntest('no workflow yaml line is too long', () => {});\n"
  );
  const selected = selectTestFiles(dir, [path.posix.join('.github/workflows', 'a.yml')]);
  assert.ok(
    selected.includes(path.join('tests', 'unit', 'workflow-line-length.test.mjs')),
    'required guard must be selected by name, not by content discovery'
  );
});

test('EXCLUDED_WORKFLOW_GUARDS: an excluded guard is never selected even though its content matches discovery', () => {
  const dir = makeScratchRepo();
  const unitDir = path.join(dir, 'tests', 'unit');
  fs.mkdirSync(unitDir, { recursive: true });
  for (const rel of EXCLUDED_WORKFLOW_GUARDS) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(
      path.join(dir, rel),
      "import { test } from 'node:test';\n// subject: .github/workflows\ntest('live api', () => {});\n"
    );
  }
  // Listed in the manifest too, so manifest discovery would find the
  // scripts/ ones if the exclusion did not apply.
  fs.writeFileSync(path.join(dir, 'tests', 'unit-test-manifest.txt'), `${[...EXCLUDED_WORKFLOW_GUARDS].join('\n')}\n`);
  const selected = selectTestFiles(dir, [path.posix.join('.github/workflows', 'a.yml')]);
  for (const rel of EXCLUDED_WORKFLOW_GUARDS) {
    assert.ok(!selected.includes(rel), `${rel} is excluded and must not run in the local floor`);
  }
});

test('EXCLUDED_WORKFLOW_GUARDS: the live-API guard is excluded, so the real repo set is failure-free and never needs a baseline', () => {
  // If this ever regresses, every workflow merge pays a baseline checkout for
  // a failure that was never actionable, and MERGE_TEST_GATE_SKIP_BASELINE=1
  // becomes an outright block.
  const selected = selectTestFiles(REPO_ROOT, [path.posix.join('.github/workflows', 'a.yml')]);
  assert.ok(selected.length > 0, 'the real repo must select some workflow guards');
  assert.ok(
    !selected.includes(path.join('tests', 'unit', 'branch-protection.test.mjs')),
    'branch-protection.test.mjs needs an admin token and must stay excluded'
  );
});

const WORKFLOW_DIR = path.join('.github', 'workflows');

function seedWorkflowGuard(dir, name, { mentionsWorkflows = true } = {}) {
  const unitDir = path.join(dir, 'tests', 'unit');
  fs.mkdirSync(unitDir, { recursive: true });
  const body = mentionsWorkflows
    ? "import { test } from 'node:test';\ntest('guards .github/workflows', () => {});\n"
    : "import { test } from 'node:test';\ntest('unrelated', () => {});\n";
  fs.writeFileSync(path.join(unitDir, name), body);
}

test('touchesWorkflows: true only for the .github/workflows/ directory prefix', () => {
  assert.equal(touchesWorkflows([path.posix.join('.github/workflows', 'test.yml')]), true);
  // A path that merely CONTAINS the string is not a workflow file. This one
  // carries the trailing slash too, so it fails unless the check is anchored
  // at the START of the path — `includes` instead of `startsWith` passes the
  // no-slash fixture and must not be allowed to pass here.
  assert.equal(touchesWorkflows(['vendor/.github/workflows/ci.yml']), false);
  assert.equal(touchesWorkflows(['docs/.github/workflows-notes.md']), false);
  assert.equal(touchesWorkflows(['src/app.tsx']), false);
  assert.equal(touchesWorkflows([]), false);
  assert.equal(touchesWorkflows(undefined), false);
});

test('shouldRunTestGate: true for a workflow-ONLY change (the BRO-2785 regression)', () => {
  // This is the exact input that used to return false and skip the floor.
  assert.equal(shouldRunTestGate(['.github/workflows/check-cron-health.yml']), true);
  assert.equal(touchesLib(['.github/workflows/check-cron-health.yml']), false);
});

test('listWorkflowGuardTestFiles: discovers by content, ignores tests that do not mention workflows', () => {
  const dir = makeScratchRepo();
  seedWorkflowGuard(dir, 'wf-guard.test.mjs');
  seedWorkflowGuard(dir, 'unrelated.test.mjs', { mentionsWorkflows: false });
  fs.writeFileSync(path.join(dir, 'tests', 'unit', 'notatest.mjs'), '// .github/workflows\n');
  const found = listWorkflowGuardTestFiles(dir);
  assert.deepEqual(found, [path.join('tests', 'unit', 'wf-guard.test.mjs')]);
});

// BRO-4812: the validator lived in scripts/, the scan read only tests/unit,
// so a landing pushed a stale DEPENDENCIES.md onto main.
test('listWorkflowGuardTestFiles: discovers manifest-listed guards outside tests/unit, honours EXCLUDED', () => {
  const dir = makeScratchRepo();
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts', 'tests'), { recursive: true });
  const wf = "// reads .github/workflows\n";
  fs.writeFileSync(path.join(dir, 'scripts', 'validate-x.test.mjs'), wf);
  fs.writeFileSync(path.join(dir, 'scripts', 'tests', 'joined.test.mjs'), "path.join('.github', 'workflows')\n");
  fs.writeFileSync(path.join(dir, 'scripts', 'unrelated.test.mjs'), '// nothing\n');
  fs.writeFileSync(path.join(dir, 'scripts', 'pre-push.test.mjs'), wf); // EXCLUDED
  fs.writeFileSync(path.join(dir, 'scripts', 'not-in-manifest.test.mjs'), wf);
  fs.writeFileSync(path.join(dir, 'tests', 'unit-test-manifest.txt'),
    'scripts/validate-x.test.mjs\nscripts/tests/joined.test.mjs\nscripts/unrelated.test.mjs\nscripts/pre-push.test.mjs\nscripts/missing.test.mjs\n');
  assert.deepEqual(listWorkflowGuardTestFiles(dir), [
    path.join('scripts', 'tests', 'joined.test.mjs'),
    path.join('scripts', 'validate-x.test.mjs'),
  ]);
});

// BRO-2483: a tree carrying scripts/lib/unit-test-collection.js is read through
// it (the manifest file is a tombstone there and is ignored).
function makeCollectorRepo() {
  const dir = makeScratchRepo();
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'unit-test-collection.js'), path.join(dir, 'scripts', 'lib', 'unit-test-collection.js'));
  fs.mkdirSync(path.join(dir, 'tests', 'unit'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts', 'tests'), { recursive: true });
  return dir;
}

test('listManifestTestFiles: a collector tree uses the collected batch, never the tombstone (BRO-2483)', () => {
  const dir = makeCollectorRepo();
  fs.writeFileSync(path.join(dir, 'scripts', 'validate-x.test.mjs'), "// reads .github/workflows\n");
  fs.writeFileSync(path.join(dir, 'scripts', 'tests', 'joined.test.mjs'), "path.join('.github', 'workflows')\n");
  fs.writeFileSync(path.join(dir, 'scripts', 'verify-live.test.mjs'), '// .github/workflows\n'); // default-excluded probe
  // A line an old branch union-merged into the tombstone: ignored.
  fs.writeFileSync(path.join(dir, 'tests', 'unit-test-manifest.txt'), '# RETIRED\nscripts/ghost.test.mjs\n');
  fs.writeFileSync(path.join(dir, 'scripts', 'ghost.test.mjs'), '// .github/workflows\n');
  assert.deepEqual(listManifestTestFiles(dir), [
    path.join('scripts', 'ghost.test.mjs'), // collected because it exists in scripts/, not because the tombstone names it
    path.join('scripts', 'tests', 'joined.test.mjs'),
    path.join('scripts', 'validate-x.test.mjs'),
  ]);
  fs.rmSync(path.join(dir, 'tests', 'unit-test-manifest.txt'));
  assert.equal(listManifestTestFiles(dir).length, 3, 'the tombstone has no effect on the list');
});

test('listManifestTestFiles + runTestGate: an EMPTY collection fails closed on a workflow change (BRO-2483)', () => {
  const dir = makeCollectorRepo();
  assert.throws(() => listManifestTestFiles(dir), NodeBatchUnavailableError);
  // REQUIRED guard present, so only the empty collection can refuse here.
  fs.writeFileSync(path.join(dir, 'scripts', 'lib', 'x.js'), '');
  const r = runTestGate({ cwd: dir, changedFiles: ['.github/workflows/a.yml'], execFn: () => { throw new Error('must not run'); } });
  assert.equal(r.passed, false);
  assert.equal(r.ran, false);
  assert.match(r.reason, /ZERO node unit tests/);
});

test('listManifestTestFiles: [] without a manifest; skips blanks, comments and non-tests', () => {
  const dir = makeScratchRepo();
  assert.deepEqual(listManifestTestFiles(dir), []);
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'unit-test-manifest.txt'), '\n# c\nscripts/a.test.mjs\n  tests/unit/b.test.mjs  \nREADME.md\n');
  assert.deepEqual(listManifestTestFiles(dir), [path.join('scripts', 'a.test.mjs'), path.join('tests', 'unit', 'b.test.mjs')]);
});

test('real repo: a workflow change selects scripts/validate-workflow-dependencies.test.mjs (BRO-4812)', () => {
  assert.ok(selectTestFiles(REPO_ROOT, ['.github/workflows/land.yml']).includes(path.join('scripts', 'validate-workflow-dependencies.test.mjs')));
});

// The invariant that stops a new test directory re-opening the blind spot:
// every CI-run workflow-mentioning test is either selected for a workflow
// change or deliberately EXCLUDED with a reason.
test('real repo: every manifest test that mentions the workflows dir is a selected or EXCLUDED workflow guard', () => {
  const selected = new Set(listWorkflowGuardTestFiles(REPO_ROOT));
  const missed = listManifestTestFiles(REPO_ROOT).filter((rel) => {
    let body = '';
    try { body = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'); } catch { return false; }
    const mentions = mentionsWorkflowsDir(body);
    return mentions && !selected.has(rel) && !EXCLUDED_WORKFLOW_GUARDS.has(rel);
  });
  assert.deepEqual(missed, []);
});

test('selectTestFiles: a test-only edit selects that test (and nothing for missing/EXCLUDED ones)', () => {
  const dir = makeScratchRepo();
  fs.writeFileSync(path.join(dir, 'scripts', 'foo.test.mjs'), '');
  assert.equal(shouldRunTestGate(['scripts/foo.test.mjs']), true);
  assert.equal(shouldRunTestGate(['tests/unit/bar.test.mjs']), true);
  assert.equal(shouldRunTestGate(['src/app.test.mjs']), false);
  assert.deepEqual(selectTestFiles(dir, ['scripts/foo.test.mjs', 'scripts/gone.test.mjs', 'scripts/pre-push.test.mjs']), [path.join('scripts', 'foo.test.mjs')]);
});

test('selectTestFiles: skips tsx-manifest tests, whether changed or reached by name, and keeps plain ones (BRO-4842)', () => {
  const dir = makeScratchRepo();
  fs.mkdirSync(path.join(dir, 'scripts', 'tests'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  for (const rel of ['scripts/tests/tm-gap.test.mjs', 'scripts/tests/fix-links.test.mjs', 'scripts/tests/plain.test.mjs']) fs.writeFileSync(path.join(dir, rel), '');
  fs.writeFileSync(path.join(dir, 'tests', 'unit-test-manifest-tsx.txt'), '# tsx batch\nscripts/tests/tm-gap.test.mjs\nscripts/tests/fix-links.test.mjs\n');
  assert.deepEqual(
    selectTestFiles(dir, ['scripts/tests/tm-gap.test.mjs', 'scripts/fix-links.js', 'scripts/tests/plain.test.mjs']),
    [path.join('scripts', 'tests', 'plain.test.mjs')],
  );
  // With no tsx manifest the same changed test is selected as before.
  fs.rmSync(path.join(dir, 'tests', 'unit-test-manifest-tsx.txt'));
  assert.deepEqual(selectTestFiles(dir, ['scripts/tests/tm-gap.test.mjs']), [path.join('scripts', 'tests', 'tm-gap.test.mjs')]);
});

test('every top-level sibling require() of the gate is copied into the bash harness scratch repo (BRO-4842)', () => {
  // The harness builds a minimal scripts/lib/ by cp; a sibling it misses makes
  // the gate die MODULE_NOT_FOUND there, which only surfaced in land.yml.
  const lib = path.join(REPO_ROOT, 'scripts', 'lib');
  const gateSrc = fs.readFileSync(path.join(lib, 'merge-post-merge-test-gate.js'), 'utf8');
  const harness = fs.readFileSync(path.join(lib, 'merge-worktree-to-main.post-merge-test-gate.test.sh'), 'utf8');
  const siblings = [...gateSrc.matchAll(/^const [^=]+= require\('\.\/([^']+)'\);/gm)].map((m) => m[1]);
  assert.ok(siblings.length >= 3, `expected top-level sibling requires, got ${siblings.join(', ')}`);
  assert.deepEqual(siblings.filter((f) => !harness.includes(`cp "$REPO_ROOT/scripts/lib/${f}"`)), []);
});

test('REQUIRED_WORKFLOW_GUARDS: the dependency validator is selected even with no manifest (BRO-4812)', () => {
  const dir = makeScratchRepo();
  fs.writeFileSync(path.join(dir, 'scripts', 'validate-workflow-dependencies.test.mjs'), '');
  assert.ok(listWorkflowGuardTestFiles(dir).includes(path.join('scripts', 'validate-workflow-dependencies.test.mjs')));
});

test('correspondingTestPaths: tests/unit, sibling and scripts/tests candidates, deduped', () => {
  assert.deepEqual(correspondingTestPaths('scripts/foo.js'), [
    path.join('tests', 'unit', 'foo.test.mjs'),
    path.join('scripts', 'foo.test.mjs'),
    path.join('scripts', 'tests', 'foo.test.mjs'),
  ]);
  assert.deepEqual(correspondingTestPaths('scripts/tests/bar.js'), [
    path.join('tests', 'unit', 'bar.test.mjs'),
    path.join('scripts', 'tests', 'bar.test.mjs'),
  ]);
});

test('listCorrespondingUnitTestFiles: picks up a sibling scripts/<base>.test.mjs', () => {
  const dir = makeScratchRepo();
  fs.writeFileSync(path.join(dir, 'scripts', 'foo.test.mjs'), '');
  assert.deepEqual(listCorrespondingUnitTestFiles(dir, ['scripts/foo.js']), [path.join('scripts', 'foo.test.mjs')]);
});

test('listWorkflowGuardTestFiles: empty when tests/unit does not exist', () => {
  assert.deepEqual(listWorkflowGuardTestFiles(makeScratchRepo()), []);
});

test('selectTestFiles: workflow-only change selects the workflow guards and no lib tests', () => {
  const dir = makeScratchRepo();
  writePassingTest(dir, 'lib-contract.test.mjs');
  seedWorkflowGuard(dir, 'wf-guard.test.mjs');
  const selected = selectTestFiles(dir, [path.posix.join('.github/workflows', 'a.yml')]);
  assert.deepEqual(selected, [path.join('tests', 'unit', 'wf-guard.test.mjs')]);
});

test('selectTestFiles: lib-only change is unchanged — still exactly the colocated tests', () => {
  const dir = makeScratchRepo();
  writePassingTest(dir, 'lib-contract.test.mjs');
  seedWorkflowGuard(dir, 'wf-guard.test.mjs');
  assert.deepEqual(
    selectTestFiles(dir, ['scripts/lib/foo.js']),
    listColocatedTestFiles(dir).sort()
  );
});

test('selectTestFiles: a change touching both classes runs the union, sorted and de-duplicated', () => {
  const dir = makeScratchRepo();
  writePassingTest(dir, 'lib-contract.test.mjs');
  seedWorkflowGuard(dir, 'wf-guard.test.mjs');
  const selected = selectTestFiles(dir, ['scripts/lib/foo.js', path.posix.join('.github/workflows', 'a.yml')]);
  // Assert the LITERAL expected array. Comparing `selected` against
  // `[...selected].sort()` or `new Set(selected)` is a tautology that
  // survives deleting the .sort() and the de-dup entirely (mutation-tested,
  // 2026-09-04) — it asserts the value equals itself.
  assert.deepEqual(selected, [
    path.join('scripts', 'lib', 'lib-contract.test.mjs'),
    path.join('tests', 'unit', 'wf-guard.test.mjs'),
  ]);
});

test('runTestGate: a workflow-only change RUNS and can FAIL — the floor is no longer a silent skip', () => {
  const dir = makeScratchRepo();
  fs.mkdirSync(path.join(dir, 'tests', 'unit'), { recursive: true });
  // Stands in for workflow-line-length.test.mjs: a guard whose subject is a
  // workflow file and which fails on the merged tree.
  fs.writeFileSync(
    path.join(dir, 'tests', 'unit', 'wf-line-length.test.mjs'),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('no .github/workflows/*.yml line exceeds 500 chars', () => { assert.equal(1, 2, 'line too long'); });\n"
  );
  const result = runTestGate({ cwd: dir, changedFiles: [path.posix.join('.github/workflows', 'probe.yml')] });
  assert.equal(result.ran, true, 'must actually run — ran:false was the bug');
  assert.equal(result.passed, false, 'must block on the workflow guard failure');
  assert.match(result.output, /exceeds 500 chars/);
});

test('runTestGate: an irrelevant diff skips and passes, naming both covered prefixes', () => {
  const result = runTestGate({ cwd: makeScratchRepo(), changedFiles: ['src/app.tsx'] });
  assert.equal(result.ran, false);
  assert.equal(result.passed, true);
  assert.match(result.reason, /scripts\/lib\//);
  assert.match(result.reason, /\.github\/workflows\//);
});

test('runTestGate: a workflow change that selects ZERO guards FAILS — an empty set is a discovery failure, not an all-clear', () => {
  // Tree has no tests/unit at all. Passing here would silently reproduce the
  // original bug: a workflow change validated by nothing, reported green.
  const result = runTestGate({
    cwd: makeScratchRepo(),
    changedFiles: [path.posix.join('.github/workflows', 'a.yml')],
  });
  assert.equal(result.ran, false);
  assert.equal(result.passed, false, 'zero workflow guards must block, not pass');
  assert.match(result.reason, /ZERO workflow guards/);
});

test('mentionsWorkflowsDir: matches the path.join idiom, not just the contiguous literal', () => {
  const dir = makeScratchRepo();
  const unitDir = path.join(dir, 'tests', 'unit');
  fs.mkdirSync(unitDir, { recursive: true });
  // The repo norm: the path is assembled from segments, so the contiguous
  // string never appears. A literal-only scan missed real guards this way.
  fs.writeFileSync(
    path.join(unitDir, 'joined-path.test.mjs'),
    "import path from 'node:path';\nconst p = path.join(root, '.github', 'workflows', 'x.yml');\n"
  );
  fs.writeFileSync(
    path.join(unitDir, 'double-quoted.test.mjs'),
    'const p = path.join(root, ".github", "workflows", "y.yml");\n'
  );
  fs.writeFileSync(path.join(unitDir, 'unrelated.test.mjs'), "const p = 'src/app.tsx';\n");
  const found = listWorkflowGuardTestFiles(dir);
  assert.ok(found.includes(path.join('tests', 'unit', 'joined-path.test.mjs')));
  assert.ok(found.includes(path.join('tests', 'unit', 'double-quoted.test.mjs')));
  assert.ok(!found.includes(path.join('tests', 'unit', 'unrelated.test.mjs')));
});

test('listWorkflowGuardTestFiles: selects the real repo guards that build their path with path.join', () => {
  // Regression pin for two guards a literal-only scan silently skipped.
  const found = listWorkflowGuardTestFiles(REPO_ROOT);
  for (const rel of [
    path.join('tests', 'unit', 'assert-broadcast-step-order.test.mjs'),
    path.join('tests', 'unit', 'stale-announced-audit-scheduled.test.mjs'),
  ]) {
    assert.ok(found.includes(rel), `${rel} is a workflow-subject guard and must be selected`);
  }
});

test('runTestGate: merged and baseline runs select from the SAME change set, so a pre-existing workflow failure does not block', () => {
  // Both trees carry the same failing workflow guard. If the baseline were
  // selected with a different change set it would run nothing, the failure
  // would look NEW, and every workflow merge would be blocked by unrelated
  // pre-existing redness.
  const failingGuard =
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n// subject: .github/workflows\ntest('live: branch protection', () => { assert.equal(1, 2, 'network'); });\n";
  const mk = () => {
    const d = makeScratchRepo();
    fs.mkdirSync(path.join(d, 'tests', 'unit'), { recursive: true });
    fs.writeFileSync(path.join(d, 'tests', 'unit', 'wf-guard.test.mjs'), failingGuard);
    return d;
  };
  const dir = mk();
  const baselineDir = mk();
  const seen = [];
  const result = runTestGate({
    cwd: dir,
    changedFiles: [path.posix.join('.github/workflows', 'a.yml')],
    execFn: (execCwd, testFiles) => {
      seen.push([execCwd, testFiles]);
      return spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...testFiles], {
        cwd: execCwd,
        encoding: 'utf8',
        env: (() => { const e = { ...process.env }; delete e.NODE_TEST_CONTEXT; return e; })(),
      });
    },
    makeBaselineCheckout: () => ({ dir: baselineDir, prepared: true }),
    removeBaselineCheckout: () => {},
  });
  assert.equal(seen.length, 2, 'merged run + baseline run');
  assert.deepEqual(seen[0][1], seen[1][1], 'both runs must execute the same file list');
  assert.equal(result.passed, true, 'a failure present in BOTH trees is pre-existing and must not block');
});

// --- BRO-3063: scripts/**/*.{js,mjs} -> tests/unit/<basename>.test.mjs ------
//
// Two incidents, same session (2026-09-08):
//   (1) scripts/lib/landed-but-open-reconciler.js changed; its colocated
//       scripts/lib/*.test.mjs passed; tests/unit/landed-but-open-reconciler.test.mjs
//       broke; the floor (armed, glob-scoped) reported green.
//   (2) scripts/linear-drain-parked.js (top-level, not scripts/lib/) changed;
//       tests/unit/linear-drain-parked.test.mjs broke; the floor never armed.
// These tests pin the fix by basename correspondence, and prove each
// incident's exact shape by mutation: the OLD selection (colocated glob only)
// would have missed it, the NEW selection (selectTestFiles) catches it.

test('touchesScripts: true for any scripts/ source file, top-level or scripts/lib/', () => {
  assert.equal(touchesScripts(['scripts/linear-drain-parked.js']), true);
  assert.equal(touchesScripts(['scripts/lib/landed-but-open-reconciler.js']), true);
  assert.equal(touchesScripts(['scripts/newsletter/generate.mjs']), true);
});

test('touchesScripts: false for a colocated test file itself, or a non-scripts path', () => {
  // .test.mjs files arm via touchesLib already (directory-only check); they
  // must not ALSO match here, which would just be redundant, but the
  // exclusion is the thing under test.
  assert.equal(touchesScripts(['scripts/lib/foo.test.mjs']), false);
  assert.equal(touchesScripts(['src/app.tsx']), false);
  assert.equal(touchesScripts([]), false);
  assert.equal(touchesScripts(undefined), false);
});

test('correspondingUnitTestPath: basename-only, ignores directory — matches both real incidents', () => {
  assert.equal(
    correspondingUnitTestPath('scripts/lib/landed-but-open-reconciler.js'),
    path.join('tests', 'unit', 'landed-but-open-reconciler.test.mjs')
  );
  assert.equal(
    correspondingUnitTestPath('scripts/linear-drain-parked.js'),
    path.join('tests', 'unit', 'linear-drain-parked.test.mjs')
  );
  assert.equal(
    correspondingUnitTestPath('scripts/newsletter/generate.mjs'),
    path.join('tests', 'unit', 'generate.test.mjs')
  );
});

test('listCorrespondingUnitTestFiles: includes only tests that actually exist on disk', () => {
  const dir = makeScratchRepo();
  fs.mkdirSync(path.join(dir, 'tests', 'unit'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'unit', 'linear-drain-parked.test.mjs'), "import { test } from 'node:test';\ntest('x', () => {});\n");
  const found = listCorrespondingUnitTestFiles(dir, [
    'scripts/linear-drain-parked.js',
    'scripts/lib/no-such-test-yet.js',
    'src/app.tsx',
  ]);
  assert.deepEqual(found, [path.join('tests', 'unit', 'linear-drain-parked.test.mjs')]);
});

test('listCorrespondingUnitTestFiles: two source files sharing a basename both resolve to the one test, de-duplicated', () => {
  const dir = makeScratchRepo();
  fs.mkdirSync(path.join(dir, 'tests', 'unit'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'unit', 'foo.test.mjs'), "import { test } from 'node:test';\ntest('x', () => {});\n");
  const found = listCorrespondingUnitTestFiles(dir, ['scripts/foo.js', 'scripts/lib/foo.js']);
  assert.deepEqual(found, [path.join('tests', 'unit', 'foo.test.mjs')]);
});

test('selectTestFiles: a scripts/lib/ change also selects its tests/unit/ correspondence, not just the colocated glob', () => {
  const dir = makeScratchRepo();
  writePassingTest(dir, 'landed-but-open-reconciler.test.mjs'); // colocated, passes
  fs.mkdirSync(path.join(dir, 'tests', 'unit'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'tests', 'unit', 'landed-but-open-reconciler.test.mjs'),
    "import { test } from 'node:test';\ntest('x', () => {});\n"
  );
  const selected = selectTestFiles(dir, ['scripts/lib/landed-but-open-reconciler.js']);
  assert.deepEqual(selected, [
    path.join('scripts', 'lib', 'landed-but-open-reconciler.test.mjs'),
    path.join('tests', 'unit', 'landed-but-open-reconciler.test.mjs'),
  ]);
  // Mutation proof: the OLD selection (colocated glob alone) would have
  // missed the tests/unit/ file entirely — this is incident 1's exact hole.
  assert.deepEqual(listColocatedTestFiles(dir), [path.join('scripts', 'lib', 'landed-but-open-reconciler.test.mjs')]);
});

test('selectTestFiles: a top-level scripts/ change selects its tests/unit/ correspondence even with zero scripts/lib/ involvement', () => {
  const dir = makeScratchRepo();
  fs.mkdirSync(path.join(dir, 'tests', 'unit'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'tests', 'unit', 'linear-drain-parked.test.mjs'),
    "import { test } from 'node:test';\ntest('x', () => {});\n"
  );
  const selected = selectTestFiles(dir, ['scripts/linear-drain-parked.js']);
  assert.deepEqual(selected, [path.join('tests', 'unit', 'linear-drain-parked.test.mjs')]);
  // Mutation proof: incident 2's exact hole — the OLD arming condition
  // (touchesLib || touchesWorkflows) is false for a top-level scripts/ file,
  // so the pre-fix floor would not have run anything at all.
  assert.equal(touchesLib(['scripts/linear-drain-parked.js']), false);
  assert.equal(touchesWorkflows(['scripts/linear-drain-parked.js']), false);
});

test('runTestGate: incident 1 shape — scripts/lib/ file, colocated test passes, tests/unit/ correspondence FAILS — REFUSED', () => {
  const dir = makeScratchRepo();
  writePassingTest(dir, 'landed-but-open-reconciler.test.mjs');
  fs.mkdirSync(path.join(dir, 'tests', 'unit'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'tests', 'unit', 'landed-but-open-reconciler.test.mjs'),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('no dispatch-ledger entry at all for this taskId -> still open, not closable', () => { assert.equal(1, 2, 'widened accepted set regression'); });\n"
  );
  const result = runTestGate({ cwd: dir, changedFiles: ['scripts/lib/landed-but-open-reconciler.js'] });
  assert.equal(result.ran, true);
  assert.equal(result.passed, false, 'incident 1 must be refused now that tests/unit/ is in scope');
  assert.match(result.output, /widened accepted set regression/);
});

test('runTestGate: incident 2 shape — top-level scripts/ file with a failing tests/unit/ correspondence — REFUSED (previously never even armed)', () => {
  const dir = makeScratchRepo();
  fs.mkdirSync(path.join(dir, 'tests', 'unit'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'tests', 'unit', 'linear-drain-parked.test.mjs'),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('main() — kill switch and dispatch wiring, fully injected (no live I/O)', () => { assert.deepEqual([{ allowAutofixFiled: true, allowAutomationParked: true }], [{ allowAutofixFiled: true }]); });\n"
  );
  const result = runTestGate({ cwd: dir, changedFiles: ['scripts/linear-drain-parked.js'] });
  assert.equal(result.ran, true, 'must actually arm and run — pre-fix this was ran:false, passed:true');
  assert.equal(result.passed, false, 'incident 2 must be refused');
});

test('runTestGate: tests/unit/ correspondence already failing on the baseline sha is NOT blocking (task #1149/#1433 behavior preserved for this new class)', () => {
  const failingCorrespondence =
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('pre-existing unit test failure', () => { assert.equal(1, 2, 'already red before this merge'); });\n";
  const mk = () => {
    const d = makeScratchRepo();
    fs.mkdirSync(path.join(d, 'tests', 'unit'), { recursive: true });
    fs.writeFileSync(path.join(d, 'tests', 'unit', 'linear-drain-parked.test.mjs'), failingCorrespondence);
    return d;
  };
  const baselineDir = mk();
  const mergedDir = mk(); // identical, unfixed pre-existing failure — this branch didn't touch it

  const result = runTestGate({
    cwd: mergedDir,
    changedFiles: ['scripts/linear-drain-parked.js'],
    makeBaselineCheckout: () => ({ dir: baselineDir, prepared: true }),
    removeBaselineCheckout: () => {},
  });
  assert.equal(result.passed, true, 'a tests/unit/ failure already red on origin/main must not block this merge');
  assert.match(result.output, /pre-existing on origin\/main/);
});

// Real-repo pin (mirrors the workflow-guard "live-API guard" pin above): the
// workflow class has REQUIRED_WORKFLOW_GUARDS + content discovery to notice
// if the guard set silently goes to zero (BRO-2785's own failure mode). The
// scripts/**/*.{js,mjs,cjs} -> tests/unit/ correspondence has no such
// invariant — it is pure basename lookup with no "must find something"
// check — so a wholesale tests/unit/ restructure could silently zero out
// this entire protection with no signal (Codex adversarial review,
// 2026-09-08). This pin at least catches total mechanism death: if it ever
// goes red, correspondence discovery broke for the ENTIRE real repo, not
// just one file.
test('listCorrespondingUnitTestFiles: the real repo has at least one live scripts/ -> tests/unit/ correspondence (mechanism-alive pin)', () => {
  const found = listCorrespondingUnitTestFiles(REPO_ROOT, [
    'scripts/linear-drain-parked.js',
    'scripts/lib/landed-but-open-reconciler.js',
  ]);
  assert.ok(found.length > 0, 'correspondence discovery found nothing for two known real files — the mechanism may be silently dead');
});

// --- BRO-2793: aggregate guards diff on payload, not just file::name ---

const AGG_FILE = path.join('tests', 'unit', 'workflow-line-length.test.mjs');
const aggEntry = (violations) => ({
  file: AGG_FILE,
  name: 'no .github/workflows/*.yml line exceeds 500 chars',
  payload: `Long lines found: ${JSON.stringify(violations)}`,
});
const aggMap = (violations) => new Map([[`${AGG_FILE}::no .github/workflows/*.yml line exceeds 500 chars`, aggEntry(violations)]]);
const V_OLD = { file: 'old.yml', line: 3, length: 501 };
const V_NEW = { file: 'new.yml', line: 9, length: 504 };

test('BRO-2793: a NEW violation on an aggregate guard already red on baseline is NEW', () => {
  const { newFailures, preExisting } = diffFailingSets(aggMap([V_OLD]), aggMap([V_OLD, V_NEW]));
  assert.equal(newFailures.length, 1);
  assert.equal(preExisting.length, 0);
});

test('BRO-2793: same aggregate violations as baseline stay pre-existing, even when only some were fixed', () => {
  assert.equal(diffFailingSets(aggMap([V_OLD]), aggMap([V_OLD])).newFailures.length, 0);
  assert.equal(diffFailingSets(aggMap([V_OLD, V_NEW]), aggMap([V_OLD])).newFailures.length, 0);
});

test('BRO-2793: an aggregate failure with no readable payload is NEW (fail safe)', () => {
  const noPayload = new Map([[`${AGG_FILE}::x`, { file: AGG_FILE, name: 'x' }]]);
  assert.equal(diffFailingSets(noPayload, noPayload).newFailures.length, 1);
});

test('BRO-2793: a non-aggregate failure with different payloads stays pre-existing (key match only)', () => {
  const mk = (p) => new Map([['a.test.mjs::t', { file: 'a.test.mjs', name: 't', payload: p }]]);
  assert.equal(diffFailingSets(mk('x 1ms'), mk('x 2ms')).newFailures.length, 0);
});

test('BRO-2793: parseTapOutput captures payload from REAL node --test output, comparable across checkouts', () => {
  const run = (violations) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro2793-'));
    const f = path.join(root, AGG_FILE);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(
      f,
      `import { test } from 'node:test'; import assert from 'node:assert/strict';\n` +
        `test('no .github/workflows/*.yml line exceeds 500 chars', () => { assert.deepEqual(${JSON.stringify(violations)}, [], 'Long lines found: ' + JSON.stringify(${JSON.stringify(violations)})); });\n`
    );
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', f], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, NODE_TEST_CONTEXT: undefined }, // else the child reports to the parent runner, not TAP
    });
    return parseTapOutput(r.stdout, fs.realpathSync(root)).failures;
  };
  const base = run([V_OLD]);
  const same = run([V_OLD]);
  const grown = run([V_OLD, V_NEW]);
  assert.equal(base.size, 1);
  assert.ok([...base.values()][0].payload.includes('old.yml'));
  assert.equal(diffFailingSets(base, same).newFailures.length, 0);
  const d = diffFailingSets(base, grown);
  assert.equal(d.newFailures.length, 1, 'new violation must block despite identical key');
  assert.equal(d.preExisting.length, 0);
});

test('BRO-2793: a pre-existing violation whose line number moved is NOT new; a second long line in the same file IS', () => {
  const moved = { ...V_OLD, line: V_OLD.line + 2 };
  assert.equal(diffFailingSets(aggMap([V_OLD]), aggMap([moved])).newFailures.length, 0);
  const second = { ...V_OLD, line: 40 };
  assert.equal(diffFailingSets(aggMap([V_OLD]), aggMap([V_OLD, second])).newFailures.length, 1);
});

test('BRO-2793: the Land gate (land-gate-delta) also blocks a new aggregate violation on an already-red base', () => {
  const { decideGateDelta } = require('./land-gate-delta.js');
  const mk = (violations) => ({
    exit: 1,
    root: '/r',
    text: `not ok 1 - ${aggEntry([]).name}\n  ---\n  location: '/r/${AGG_FILE}:1:1'\n  failureType: 'testCodeFailure'\n  error: |-\n    Long lines found: ${JSON.stringify(violations)}\n    + actual - expected\n  code: 'ERR_ASSERTION'\n  ...\n`,
  });
  assert.equal(decideGateDelta({ gate: 'unit-tests-node', base: mk([V_OLD]), branch: mk([V_OLD]) }).verdict, 'pass');
  assert.equal(decideGateDelta({ gate: 'unit-tests-node', base: mk([V_OLD]), branch: mk([V_OLD, V_NEW]) }).verdict, 'fail');
});

// BRO-2874: an unparseable non-zero merged run is re-run once before blocking.
test('runTestGate: unparseable first run that PASSES on re-run is not blocked (BRO-2874)', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  let calls = 0;
  const result = runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    execFn: () => (++calls === 1
      ? { status: null, signal: 'SIGTERM', stdout: 'TimeoutError: linear\n', stderr: '' }
      : { status: 0, stdout: 'ok\n', stderr: '' }),
    makeBaselineCheckout: () => { throw new Error('baseline must not be built'); },
    removeBaselineCheckout: () => {},
  });
  assert.equal(calls, 2);
  assert.equal(result.passed, true);
  assert.match(result.output, /re-ran once/);
});

test('runTestGate: unparseable on BOTH runs blocks, and never claims NEW/collision (BRO-2874)', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  let calls = 0;
  for (const withBaseline of [true, false]) {
    calls = 0;
    const result = runTestGate({
      cwd: dir,
      changedFiles: ['scripts/lib/review-file-writer.js'],
      execFn: () => { calls++; return { status: 7, stdout: 'crash\n', stderr: '' }; },
      makeBaselineCheckout: withBaseline ? () => ({ dir, prepared: true }) : null,
      removeBaselineCheckout: () => {},
    });
    assert.equal(calls, 2);
    assert.equal(result.passed, false);
    assert.match(result.reason, /status=7/);
    if (withBaseline) {
      assert.match(result.output, /baseline was NOT consulted/);
      assert.match(result.reason, /baseline NOT consulted/);
    }
    assert.doesNotMatch(result.reason, /NEW|collision/);
    assert.doesNotMatch(result.reason, /passed/);
    assert.match(result.reason, /baseline NOT consulted/);
  }
});

test('runTestGate: a parseable failure is NOT re-run (BRO-2874)', () => {
  const dir = makeScratchRepo();
  writeFailingTest(dir);
  let calls = 0;
  runTestGate({
    cwd: dir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    execFn: () => { calls++; return { status: 1, stdout: 'TAP version 13\nnot ok 1 - boom\n  ---\n  duration_ms: 1\n  ...\n', stderr: '' }; },
  });
  assert.equal(calls, 1);
});

// BRO-5700: land.js's small in-mutex re-check asks for the listed tests only.
test('selectTestFiles onlyListed: no whole scripts/lib suite, but listed tests, corresponding tests and workflow guards stay', () => {
  const input = ['scripts/lib/land-branch.js', 'scripts/lib/land-gate-delta.test.mjs'];
  const full = selectTestFiles(REPO_ROOT, input);
  const small = selectTestFiles(REPO_ROOT, input, { onlyListed: true });
  assert.ok(full.includes('scripts/lib/merge-post-merge-test-gate.test.mjs'), 'precondition: the full mode expands to the whole scripts/lib suite');
  assert.ok(!small.includes('scripts/lib/merge-post-merge-test-gate.test.mjs'), 'onlyListed skips the suite expansion');
  assert.ok(small.includes('scripts/lib/land-gate-delta.test.mjs'), 'a listed test still runs');
  assert.ok(small.includes('scripts/lib/land-branch.test.mjs'), 'the changed file\'s own test (correspondingTestPaths) still runs');
  assert.ok(small.length < full.length / 4, `onlyListed is a small subset (${small.length} of ${full.length})`);
  const wf = selectTestFiles(REPO_ROOT, ['.github/workflows/land.yml'], { onlyListed: true });
  assert.ok(REQUIRED_WORKFLOW_GUARDS.some((g) => wf.includes(g)), 'workflow guards stay, or a workflow-only branch would refuse on zero guards');
});

test('runTestGate threads onlyListed into the test selection', () => {
  let ran = null;
  const execFn = (_cwd, files) => { ran = files; return { status: 0, stdout: '', stderr: '' }; };
  runTestGate({ cwd: REPO_ROOT, changedFiles: ['scripts/lib/land-branch.js'], execFn, onlyListed: true });
  assert.ok(ran && !ran.includes('scripts/lib/merge-post-merge-test-gate.test.mjs'));
  runTestGate({ cwd: REPO_ROOT, changedFiles: ['scripts/lib/land-branch.js'], execFn });
  assert.ok(ran.includes('scripts/lib/merge-post-merge-test-gate.test.mjs'));
});

// --- BRO-5940: stale worktree data must read as ENV, not "real bugs, file a card" ---

const PRE = [{ file: 'scripts/lib/outlet-mismatch-heal.test.mjs', name: 'keeps the label' }];

test('describePreExisting: no stale copies keeps the original real-bug wording', () => {
  const out = describePreExisting(PRE, []);
  assert.match(out, /pre-existing on origin\/main/);
  assert.match(out, /still real bugs, file a card/);
  assert.doesNotMatch(out, /ENV/);
});

test('describePreExisting: stale copies are labelled ENV with the refresh command and keep the escalation', () => {
  const out = describePreExisting(PRE, ['shows.json', 'reviews.json']);
  assert.match(out, /pre-existing on origin\/main/);
  assert.match(out, /ENV: likely stale local data/);
  assert.match(out, /shows\.json reviews\.json/);
  assert.match(out, /\.\/scripts\/setup-local-data\.sh/);
  assert.match(out, /still fail are real bugs: file a card/);
  assert.doesNotMatch(out, /but still real bugs, file a card:/);
  assert.match(out, /outlet-mismatch-heal\.test\.mjs::keeps the label/);
});

function gateWith(staleCopiesFn) {
  const baselineDir = makeScratchRepo();
  writeFailingTest(baselineDir, 'old.test.mjs');
  const mergedDir = makeScratchRepo();
  writeFailingTest(mergedDir, 'old.test.mjs');
  return runTestGate({
    cwd: mergedDir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    makeBaselineCheckout: () => ({ dir: baselineDir, prepared: true }),
    removeBaselineCheckout: () => {},
    staleCopiesFn,
  });
}

test('runTestGate: stale data labels the pre-existing block ENV and never changes the verdict', () => {
  const r = gateWith(() => ['shows.json']);
  assert.equal(r.passed, true);
  assert.match(r.output, /ENV: likely stale local data/);
  assert.match(r.output, /old\.test\.mjs::/);
});

test('runTestGate: a throwing staleCopiesFn falls back to the original wording, verdict unchanged', () => {
  const r = gateWith(() => { throw new Error('boom'); });
  assert.equal(r.passed, true);
  assert.match(r.output, /still real bugs, file a card/);
});

test('runTestGate: stale data plus a NEW failure still blocks (the label never softens a block)', () => {
  const baselineDir = makeScratchRepo();
  writeFailingTest(baselineDir, 'old.test.mjs');
  const mergedDir = makeScratchRepo();
  writeFailingTest(mergedDir, 'old.test.mjs');
  writeFailingTest(mergedDir, 'new.test.mjs');
  const r = runTestGate({
    cwd: mergedDir,
    changedFiles: ['scripts/lib/review-file-writer.js'],
    makeBaselineCheckout: () => ({ dir: baselineDir, prepared: true }),
    removeBaselineCheckout: () => {},
    staleCopiesFn: () => ['shows.json'],
  });
  assert.equal(r.passed, false);
  assert.match(r.output, /NEW since origin\/main/);
  assert.match(r.output, /ENV: likely stale local data/);
});

test('computeTestGateTimeoutMs (BRO-7947): scales with load, floors at 12 min, ceilings at 14 min', () => {
  const MIN = 60 * 1000;
  // measured failing case: 1551 files, load 23.3 on 14 cores -> must exceed the 8:22 the run took
  const loaded = computeTestGateTimeoutMs({ fileCount: 1551, loadAvg: 23.3, cores: 14 });
  assert.ok(loaded >= 12 * MIN && loaded <= TEST_GATE_MAX_TIMEOUT_MS, `loaded cap ${loaded}`);
  assert.equal(computeTestGateTimeoutMs({ fileCount: 1551, loadAvg: 0.5, cores: 14 }), 12 * MIN, 'idle machine keeps the 12 min local floor');
  assert.equal(computeTestGateTimeoutMs({ fileCount: 1551, loadAvg: 400, cores: 14 }), TEST_GATE_MAX_TIMEOUT_MS, 'ceiling');
  assert.equal(computeTestGateTimeoutMs({ fileCount: 5, loadAvg: 99, cores: 1 }) >= 12 * MIN, true);
  assert.equal(computeTestGateTimeoutMs({ fileCount: 1551, loadAvg: 40, cores: 14, env: { MERGE_TEST_GATE_NO_LOAD_SCALING: '1' } }), TEST_GATE_CI_TIMEOUT_MS, 'CI land opts out of load scaling and takes its own fixed cap');
  assert.equal(computeTestGateTimeoutMs({ fileCount: 1, loadAvg: 0, cores: 4, env: { MERGE_TEST_GATE_TIMEOUT_MS: '90000' } }), 90000, 'valid override wins');
  for (const bad of ['abc', '0', '-5', '']) {
    assert.equal(computeTestGateTimeoutMs({ fileCount: 1551, loadAvg: 0, cores: 4, env: { MERGE_TEST_GATE_TIMEOUT_MS: bad } }), 12 * MIN, `bad override ${bad} falls back`);
  }
});

test('runTestGate passes ONE computed cap to every spawn and keeps the kill fail-safe (BRO-7947)', () => {
  const caps = [];
  const files = ['scripts/lib/merge-post-merge-test-gate.test.mjs'];
  // env: {} (BRO-8027): this case is about the LOCAL cap; reading process.env
  // made it red wherever an operator or the Land job had set a gate knob.
  const pass = runTestGate({ cwd: process.cwd(), changedFiles: files, onlyListed: true, env: {}, execFn: (cwd, tf, cap) => { caps.push(cap); return { status: 0, stdout: '', stderr: '' }; } });
  assert.equal(pass.ran, true);
  assert.equal(caps.length, 1);
  assert.ok(Number.isInteger(caps[0]) && caps[0] >= TEST_GATE_LOCAL_MIN_TIMEOUT_MS && caps[0] <= TEST_GATE_MAX_TIMEOUT_MS);
  assert.match(pass.reason, new RegExp(`in \\d+s \\(cap ${Math.round(caps[0] / 1000)}s\\)`));
  // A local kill still blocks without retrying past the local push lock.
  let spawns = 0;
  const killed = runTestGate({ cwd: process.cwd(), changedFiles: files, onlyListed: true, env: {},
    makeBaselineCheckout: () => { throw new Error('baseline must not be consulted'); },
    execFn: () => { spawns++; return { status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' }, stdout: '', stderr: '' }; } });
  assert.equal(spawns, 1);
  assert.equal(killed.passed, false);
  // the Land job's env gives every spawn the fixed CI cap
  const ciCaps = [];
  runTestGate({ cwd: process.cwd(), changedFiles: files, onlyListed: true, env: { MERGE_TEST_GATE_NO_LOAD_SCALING: '1' }, execFn: (cwd, tf, cap) => { ciCaps.push(cap); return { status: 0, stdout: '', stderr: '' }; } });
  assert.deepEqual(ciCaps, [TEST_GATE_CI_TIMEOUT_MS]);
});

test('MERGE_TEST_GATE_TIMEOUT_MS override: bad/zero values never disable the timeout; opt-out wins (BRO-7947)', () => {
  const c = (env) => computeTestGateTimeoutMs({ fileCount: 1, loadAvg: 0, cores: 4, env });
  assert.equal(c({ MERGE_TEST_GATE_TIMEOUT_MS: '0.1' }), 12 * 60 * 1000);
  assert.equal(c({ MERGE_TEST_GATE_TIMEOUT_MS: '999999999999' }), 60 * 60 * 1000);
  assert.equal(c({ MERGE_TEST_GATE_TIMEOUT_MS: '90000', MERGE_TEST_GATE_NO_LOAD_SCALING: '1' }), TEST_GATE_CI_TIMEOUT_MS);
  const mutex = require('node:fs').readFileSync(new URL('./push-mutex.sh', import.meta.url), 'utf8');
  const lockSec = Number(/PUSH_LOCK_TIMEOUT_SEC:-(\d+)/.exec(mutex)[1]);
  assert.ok(TEST_GATE_MAX_TIMEOUT_MS < lockSec * 1000, 'one spawn must finish before push-lock waiters fail open');
});

test('land-branch opts the CI land gate out of load scaling (BRO-7947)', () => {
  const land = require('node:fs').readFileSync(new URL('./land-branch.js', import.meta.url), 'utf8');
  assert.match(land, /MERGE_TEST_GATE_NO_LOAD_SCALING: '1'/);
});

// --- BRO-8124: a floor killed mid-way must not leak its baseline checkout ---
// The floor's baseline checkout is made by the real makeFreshCheckout with the
// real baselineCheckoutOptions; the child is then SIGKILLed (what a job cancel
// or an escalated cap kill does), so no finally / exit handler runs. land-
// branch.js calls reapKilledBaselineCheckouts() right after the floor returns;
// with that call the 1-4GB merge-test-gate-baseline-* dir must be gone.
test('BRO-8124: killing a floor mid-baseline leaves no merge-test-gate-baseline dir once the caller reaps', async (t) => {
  const { reapKilledBaselineCheckouts } = require('./merge-post-merge-test-gate.js');
  const fsm = require('node:fs');
  const osm = require('node:os');
  const pathm = require('node:path');
  const cp = require('node:child_process');
  const tmp = fsm.realpathSync(fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'bro8124-floor-')));
  const sh = (cwd, ...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const origin = pathm.join(tmp, 'origin.git');
    const repo = pathm.join(tmp, 'repo');
    sh(tmp, 'init', '-q', '--bare', origin);
    sh(tmp, 'init', '-q', '-b', 'main', repo);
    fsm.writeFileSync(pathm.join(repo, 'a.txt'), 'a\n');
    sh(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A');
    sh(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'seed');
    sh(repo, 'remote', 'add', 'origin', origin);
    sh(repo, 'push', '-q', 'origin', 'main');
    const program = `
      const { baselineCheckoutOptions } = require(process.argv[1]);
      const { makeFreshCheckout } = require(process.argv[2]);
      const co = makeFreshCheckout(baselineCheckoutOptions({ MERGE_TEST_GATE_REPO_DIR: process.argv[3] }));
      console.log(JSON.stringify({ dir: co.dir, wt: co.wt }));
      process.kill(process.pid, 'SIGKILL');
    `;
    const r = cp.spawnSync(process.execPath, ['-e', program, require.resolve('./merge-post-merge-test-gate.js'), require.resolve('./acceptance-check-core.js'), repo], {
      encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: tmp },
    });
    if (r.signal !== 'SIGKILL' && require('./storage-deferral-skip.js').skipForStorageDeferral(t, r)) return; // BRO-8815
    assert.equal(r.signal, 'SIGKILL', r.stderr);
    const co = JSON.parse(r.stdout.trim().split('\n').at(-1));
    assert.ok(pathm.basename(co.dir).startsWith('merge-test-gate-baseline-'));
    assert.ok(fsm.existsSync(co.wt), 'precondition: the killed floor leaked its checkout');
    const reaped = reapKilledBaselineCheckouts({ roots: [tmp] });
    assert.equal(reaped.removed, 1, JSON.stringify(reaped.results));
    assert.equal(fsm.existsSync(co.dir), false, 'leaked baseline dir must be gone');
    assert.ok(!sh(repo, 'worktree', 'list').includes(co.wt), 'worktree must be deregistered');
  } finally {
    fsm.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// BRO-9244: a live-world probe (top-level scripts/verify-*, not OPT_IN) fails by
// design until its data exists; the local floor must not run it (CI never does).
test('selectTestFiles skips live-world verify-* probes on both routes, keeps OPT_IN and normal tests', () => {
  const dir = makeScratchRepo();
  const s = path.join(dir, 'scripts');
  fs.mkdirSync(s, { recursive: true });
  const body = "import { test } from 'node:test';\ntest('x', () => {});\n";
  for (const f of ['verify-foo.test.mjs', 'verify-bar.test.mjs', 'verify-bar.js', 'verify-feedback-requests-live.test.mjs', 'plain.test.mjs']) fs.writeFileSync(path.join(s, f), f.endsWith('.js') ? '' : body);
  const selected = selectTestFiles(dir, ['scripts/verify-foo.test.mjs', 'scripts/verify-bar.js', 'scripts/verify-feedback-requests-live.test.mjs', 'scripts/plain.test.mjs'], { onlyListed: true });
  assert.ok(!selected.includes(path.join('scripts', 'verify-foo.test.mjs')), 'changed probe not selected');
  assert.ok(!selected.includes(path.join('scripts', 'verify-bar.test.mjs')), 'probe reached via its sibling source not selected');
  assert.ok(selected.includes(path.join('scripts', 'verify-feedback-requests-live.test.mjs')), 'OPT_IN verify test still selected');
  assert.ok(selected.includes(path.join('scripts', 'plain.test.mjs')), 'normal changed test still selected');
});
