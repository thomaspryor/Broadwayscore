// BRO-10184: land-local-check runs the changed tests the way the Land job does (land.js
// colocated-tests: every changed test, no baseline, every secret stripped) and warns in the two
// cases no gate judges. land/bro-10173 was CLEAN locally and refused 25 minutes into the Land run,
// because its new test needed a key only the session had.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const L = require(path.join(ROOT, 'scripts/lib/land-local-check.js'));
const AC = require(path.join(ROOT, 'scripts/lib/autonomous-checks.js'));
const realFT = require(path.join(ROOT, 'scripts/lib/land-fast-tests.js'));

const SECRET = 'BRO10184_FAKE_KEY';
// node --test marks its children; a nested `node --test` that inherits the mark reports nothing.
const sessionEnv = (extra = {}) => { const e = { ...process.env, ...extra }; delete e.NODE_TEST_CONTEXT; return e; };

/** A throwaway "repo" holding the given test files; FT is faked to pick exactly those. */
function fixture(files, { gated = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro10184-'));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  }
  const FT = {
    changedFiles: () => Object.keys(files),
    colocatedTests: () => Object.keys(files).map((file) => ({ file, tsx: false })),
    universeFor: () => ({ nodeSet: new Set(gated), tsxSet: new Set() }),
    gateFor: realFT.gateFor,
  };
  return { root, FT, done: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) };
}

const NEEDS_KEY = `import { test } from 'node:test'; import assert from 'node:assert/strict';
test('reads the board', () => { assert.equal(process.env.${SECRET}, 'yes'); });\n`;
const SKIPS_WITHOUT_KEY = `import { test } from 'node:test'; import assert from 'node:assert/strict';
test('reads the board', { skip: !process.env.${SECRET} && 'no key here' }, () => { assert.equal(process.env.${SECRET}, 'yes'); });\n`;
const ALWAYS_FAILS = `import { test } from 'node:test'; import assert from 'node:assert/strict';
test('is broken', () => { assert.equal(1, 2); });\n`;
const PASSES = `import { test } from 'node:test';
test('fine', () => {});\n`;

test('a changed test that passes only with a session key is flagged needs-secret (the land/bro-10173 miss)', () => {
  const f = fixture({ 'tests/live/needs-key.test.mjs': NEEDS_KEY, 'tests/unit/fine.test.mjs': PASSES });
  try {
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, env: sessionEnv({ [SECRET]: 'yes' }) });
    assert.deepEqual(r.warnings.map((w) => [w.file, w.kind]), [['tests/live/needs-key.test.mjs', 'needs-secret']]);
    assert.match(r.warnings[0].detail, /reads the board/, 'the failing test is named');
    assert.deepEqual(r.notJudged, []);
    const lines = L.colocatedAdvisoryLines(r);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /WARNING, the Land job would likely refuse this branch: tests\/live\/needs-key\.test\.mjs passes here only because this session has keys/);
  } finally { f.done(); }
});

test('the same test written to skip without its key is quiet', () => {
  const f = fixture({ 'tests/live/skips.test.mjs': SKIPS_WITHOUT_KEY });
  try {
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, env: sessionEnv({ [SECRET]: 'yes' }) });
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(L.colocatedAdvisoryLines(r), ['land-local-check: the 1 changed test file(s) hold up the way the Land job runs them (no secrets)']);
  } finally { f.done(); }
});

test('a test that fails either way is flagged only when no CI gate holds it', () => {
  const name = 'tests/unit/broken.test.mjs';
  const ungated = fixture({ [name]: ALWAYS_FAILS });
  const gated = fixture({ [name]: ALWAYS_FAILS }, { gated: [name] });
  try {
    const u = L.landColocatedAdvisory({ root: ungated.root, base: 'B', head: 'H', FT: ungated.FT, env: sessionEnv() });
    assert.deepEqual(u.warnings.map((w) => [w.file, w.kind]), [[name, 'ungated']]);
    assert.match(L.colocatedAdvisoryLines(u)[0], /belongs to no CI gate, and the Land job runs every changed test/);
    // In a gate: the gauntlet above compares it with the base (a machine-only failure is forgiven there).
    const g = L.landColocatedAdvisory({ root: gated.root, base: 'B', head: 'H', FT: gated.FT, env: sessionEnv() });
    assert.deepEqual(g.warnings, []);
  } finally { ungated.done(); gated.done(); }
});

test('the first run gets the Land job environment: allowlisted, no keys, no main-checkout .env', () => {
  const f = fixture({ 'tests/unit/fine.test.mjs': PASSES });
  const calls = [];
  const exec = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return ''; };
  try {
    L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, exec, env: { ...process.env, LINEAR_API_KEY: 'k', OPENAI_API_KEY: 'k', [SECRET]: 'yes', PATH: process.env.PATH } });
    assert.equal(calls.length, 1);
    const env = calls[0].opts.env;
    for (const k of ['LINEAR_API_KEY', 'OPENAI_API_KEY', SECRET]) assert.equal(env[k], undefined, `${k} must not reach the test`);
    assert.equal(env.BSC_REPO_ROOT, f.root);
    const allowed = new Set([...AC.KEEP_ENV, ...AC.NETWORK_ENV, 'BSC_REPO_ROOT', ...Object.keys(AC.checksEnv({ env: {}, home: f.root }))]);
    assert.deepEqual(Object.keys(env).filter((k) => !allowed.has(k)), [], 'only what checksEnv lets through');
    assert.deepEqual(calls[0].args.slice(0, 2), ['--test', '--test-reporter=tap']);
    assert.equal(calls[0].opts.cwd, f.root);
    assert.equal(fs.existsSync(env.HOME), false, 'the throwaway HOME is removed');
  } finally { f.done(); }
});

test('a timeout or a command that cannot start is "not judged", never a warning', () => {
  const f = fixture({ 'tests/unit/slow.test.mjs': PASSES });
  try {
    for (const code of ['ETIMEDOUT', 'ENOBUFS', 'ENOENT']) {
      const exec = () => { throw Object.assign(new Error(code), { code }); };
      const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, exec, env: sessionEnv() });
      assert.deepEqual(r.warnings, [], code);
      assert.deepEqual(r.notJudged, ['tests/unit/slow.test.mjs'], code);
      assert.match(L.colocatedAdvisoryLines(r)[0], /could not be tried the way the Land job runs them/);
    }
  } finally { f.done(); }
});

test('nothing changed that the Land job would run: no command, no lines', () => {
  let ran = 0;
  const FT = { changedFiles: () => ['README.md'], colocatedTests: () => [] };
  const r = L.landColocatedAdvisory({ root: ROOT, base: 'B', head: 'H', FT, exec: () => { ran++; } });
  assert.deepEqual(r, { files: [], warnings: [], notJudged: [] });
  assert.equal(ran, 0);
  assert.deepEqual(L.colocatedAdvisoryLines(r), []);
  // A diff git could not compute (shallow clone) is the same: nothing to run.
  assert.deepEqual(L.landColocatedAdvisory({ root: ROOT, base: 'B', head: 'H', FT: { changedFiles: () => null, colocatedTests: () => { throw new Error('unreachable'); } } }).files, []);
});

test('the file list comes from land.js\'s own selection, and the step never changes the verdict', () => {
  // Real selection on this repo: a changed never-CI live test and the test beside a changed lib file.
  const picked = realFT.colocatedTests(ROOT, ['tests/live/codex-lane-alarm-clean.test.mjs', 'scripts/lib/check-paths.js']).map((c) => c.file);
  assert.ok(picked.includes('tests/live/codex-lane-alarm-clean.test.mjs'), 'a changed test in no CI gate is selected');
  assert.ok(picked.includes('scripts/lib/check-paths.test.mjs'), 'the test beside a changed source file is selected');
  const src = fs.readFileSync(path.join(ROOT, 'scripts/lib/land-local-check.js'), 'utf8');
  const at = src.indexOf("process.env.LAND_LOCAL_COLOCATED_DISABLE !== '1'");
  assert.ok(at > 0, 'main calls the step behind its off switch');
  const block = src.slice(at, src.indexOf('console.log(`land-local-check: ${clean ?', at));
  assert.match(block, /colocatedAdvisoryLines\(landColocatedAdvisory\(\{ root: ROOT, base, head \}\)\)/);
  assert.doesNotMatch(block, /clean\s*=|return\s+\d/, 'advisory: it prints, it never sets the verdict or returns');
  assert.match(block, /catch \(e\)/, 'an error in the step cannot break the check');
});
