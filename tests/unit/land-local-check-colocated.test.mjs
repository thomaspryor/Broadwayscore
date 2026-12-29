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
function fixture(files, { gated = [], e2e = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro10184-'));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  }
  const FT = {
    changedFiles: () => Object.keys(files),
    colocatedTests: () => Object.keys(files).map((file) => ({ file, tsx: false })),
    universeFor: (_root, opts = {}) => ({ nodeSet: new Set(gated), tsxSet: new Set(), e2eSet: new Set(opts.includeE2e ? e2e : []) }),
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

/** execFileSync, recording each call's files and whether the session key reached it. */
function spyExec(calls) {
  const real = require('node:child_process').execFileSync;
  return (cmd, args, opts) => {
    calls.push({ files: args.filter((x) => /\.test\.mjs$/.test(x)), keyed: opts.env[SECRET] !== undefined });
    return real(cmd, args, opts);
  };
}

test('a changed never-CI test that needs a session key is flagged, and never handed the key (the land/bro-10173 miss)', () => {
  const f = fixture({ 'tests/live/needs-key.test.mjs': NEEDS_KEY, 'tests/unit/fine.test.mjs': PASSES }, { gated: ['tests/unit/fine.test.mjs'] });
  const calls = [];
  try {
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, exec: spyExec(calls), env: sessionEnv({ [SECRET]: 'yes' }) });
    assert.deepEqual(r.warnings.map((w) => [w.file, w.kind]), [['tests/live/needs-key.test.mjs', 'ungated']]);
    assert.match(r.warnings[0].detail, /reads the board/, 'the failing test is named');
    assert.deepEqual([r.notes, r.notJudged], [[], []]);
    assert.equal(calls.some((c) => c.keyed), false, 'a test in no gate is never run with this session\'s keys');
    const lines = L.colocatedAdvisoryLines(r);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /WARNING, the Land job would likely refuse this branch: tests\/live\/needs-key\.test\.mjs fails with secrets stripped, belongs to no CI gate/);
  } finally { f.done(); }
});

test('a gated test that passes only with a session key is flagged needs-secret', () => {
  const name = 'tests/unit/needs-key.test.mjs';
  const f = fixture({ [name]: NEEDS_KEY }, { gated: [name] });
  const calls = [];
  try {
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, exec: spyExec(calls), env: sessionEnv({ [SECRET]: 'yes' }) });
    assert.deepEqual(r.warnings.map((w) => [w.file, w.kind]), [[name, 'needs-secret']]);
    assert.deepEqual(calls.map((c) => c.keyed), [false, true], 'stripped first; the keyed re-run only because the gauntlet already runs gated tests that way');
    assert.match(L.colocatedAdvisoryLines(r)[0], /passes here only because this session has keys the Land job strips/);
  } finally { f.done(); }
});

test('the same test written to skip without its key is quiet when a CI gate also runs it', () => {
  const f = fixture({ 'tests/unit/skips.test.mjs': SKIPS_WITHOUT_KEY }, { gated: ['tests/unit/skips.test.mjs'] });
  try {
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, env: sessionEnv({ [SECRET]: 'yes' }) });
    assert.deepEqual([r.warnings, r.notes, r.notJudged], [[], [], []]);
    assert.deepEqual(L.colocatedAdvisoryLines(r), ['land-local-check: the 1 changed test file(s) hold up the way the Land job runs them (no secrets)']);
  } finally { f.done(); }
});

// The step's first real use (land/bro-10184-sibling): tests/live/codex-lane-alarm-clean.test.mjs skipped
// here with nothing readable, this step said it 'holds up', and the Land job refused it, because the
// Land runner can read GitHub and so took a different path through the test. A never-CI test that
// passes or skips here is reported as not proven, and is never counted in the 'hold up' line.
test('a never-CI test that passes or skips here is reported as not proven, never as holding up', () => {
  const f = fixture({ 'tests/live/skips.test.mjs': SKIPS_WITHOUT_KEY, 'tests/unit/fine.test.mjs': PASSES }, { gated: ['tests/unit/fine.test.mjs'] });
  try {
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, env: sessionEnv({ [SECRET]: 'yes' }) });
    assert.deepEqual([r.warnings, r.notes, r.notJudged], [[], [], []]);
    assert.deepEqual(r.unproven, ['tests/live/skips.test.mjs']);
    const lines = L.colocatedAdvisoryLines(r);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /note, 1 changed test file\(s\) belong to no CI test gate and passed or skipped here without secrets: tests\/live\/skips\.test\.mjs\. That is not proof for the Land job/);
    assert.equal(lines[1], 'land-local-check: the 1 changed test file(s) in a CI gate hold up the way the Land job runs them (no secrets)');
    // Alone, there is no 'hold up' line at all.
    const only = L.colocatedAdvisoryLines({ files: ['tests/live/skips.test.mjs'], warnings: [], notes: [], notJudged: [], unproven: ['tests/live/skips.test.mjs'] });
    assert.equal(only.length, 1);
    assert.doesNotMatch(only.join(' '), /hold up/);
    // A flagged never-CI test is not also listed as unproven.
    const g = fixture({ 'tests/live/needs-key.test.mjs': NEEDS_KEY });
    try { assert.deepEqual(L.landColocatedAdvisory({ root: g.root, base: 'B', head: 'H', FT: g.FT, env: sessionEnv({ [SECRET]: 'yes' }) }).unproven, []); } finally { g.done(); }
  } finally { f.done(); }
});

// CI also runs the e2e-unit manifest, which gateFor does not know: 76 of its 77 files would otherwise
// be called 'in no CI gate' (review finding on this change).
test('a test in the e2e-unit manifest counts as gated: not unproven when it passes, not "ungated" when it fails', () => {
  const f = fixture({ 'tests/unit/e2e-ok.test.mjs': PASSES, 'tests/unit/e2e-key.test.mjs': NEEDS_KEY }, { e2e: ['tests/unit/e2e-ok.test.mjs', 'tests/unit/e2e-key.test.mjs'] });
  try {
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, env: sessionEnv({ [SECRET]: 'yes' }) });
    assert.deepEqual(r.unproven, []);
    assert.deepEqual(r.warnings.map((w) => [w.file, w.kind]), [['tests/unit/e2e-key.test.mjs', 'needs-secret']]);
  } finally { f.done(); }
  // The real universe loads the manifest when asked.
  assert.ok(realFT.universeFor(ROOT, { includeE2e: true }).e2eSet.size > 10, 'the e2e-unit manifest is loaded');
});

test('a gated test that fails either way gets a note, and nothing claims the tests hold up', () => {
  const name = 'tests/unit/broken.test.mjs';
  const gated = fixture({ [name]: ALWAYS_FAILS, 'tests/unit/fine.test.mjs': PASSES }, { gated: [name, 'tests/unit/fine.test.mjs'] });
  const ungated = fixture({ [name]: ALWAYS_FAILS });
  try {
    // In a gate: the gauntlet compares it with the base (a machine-only failure is forgiven there); the Land job does not.
    const g = L.landColocatedAdvisory({ root: gated.root, base: 'B', head: 'H', FT: gated.FT, env: sessionEnv() });
    assert.deepEqual(g.warnings, []);
    assert.deepEqual(g.notes.map((n) => n.file), [name]);
    const lines = L.colocatedAdvisoryLines(g);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /note, tests\/unit\/broken\.test\.mjs fails here with and without this session's keys/);
    assert.equal(lines.some((l) => /hold up/.test(l)), false);
    const u = L.landColocatedAdvisory({ root: ungated.root, base: 'B', head: 'H', FT: ungated.FT, env: sessionEnv() });
    assert.deepEqual(u.warnings.map((w) => [w.file, w.kind]), [[name, 'ungated']]);
  } finally { gated.done(); ungated.done(); }
});

test('a batch that fails only when run together is flagged, not reported as holding up', () => {
  const f = fixture({ 'tests/unit/a.test.mjs': PASSES, 'tests/unit/b.test.mjs': PASSES });
  try {
    let n = 0;
    const exec = () => { if (n++ === 0) throw Object.assign(new Error('exit 1'), { status: 1, stdout: 'not ok 1 - a and b share a port\n' }); return ''; };
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, exec, env: sessionEnv() });
    assert.deepEqual(r.warnings.map((w) => w.kind), ['together']);
    assert.match(L.colocatedAdvisoryLines(r)[0], /pass one at a time but fail when run together, as the Land job runs them \(.*share a port/);
  } finally { f.done(); }
});

test('the first run gets the Land job environment: allowlisted, no keys, no main-checkout .env', () => {
  const f = fixture({ 'tests/unit/fine.test.mjs': PASSES });
  const calls = [];
  const exec = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return ''; };
  try {
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, exec, env: { ...process.env, LINEAR_API_KEY: 'k', OPENAI_API_KEY: 'k', [SECRET]: 'yes', PATH: process.env.PATH } });
    assert.equal(calls.length, 1);
    const env = calls[0].opts.env;
    for (const k of ['LINEAR_API_KEY', 'OPENAI_API_KEY', SECRET]) assert.equal(env[k], undefined, `${k} must not reach the test`);
    assert.equal(env.BSC_REPO_ROOT, f.root);
    const allowed = new Set([...AC.KEEP_ENV, ...AC.NETWORK_ENV, 'BSC_REPO_ROOT', ...Object.keys(AC.checksEnv({ env: {}, home: f.root }))]);
    assert.deepEqual(Object.keys(env).filter((k) => !allowed.has(k)), [], 'only what checksEnv lets through');
    assert.deepEqual(calls[0].args.slice(0, 2), ['--test', '--test-reporter=tap']);
    assert.equal(calls[0].opts.cwd, f.root);
    assert.equal(fs.existsSync(env.HOME), false, 'the throwaway HOME is removed');
    assert.equal(r.envFile, false);
    // A .env in the checkout is still readable by a test: say so instead of claiming "no secrets" flatly.
    fs.writeFileSync(path.join(f.root, '.env'), 'X=1\n');
    const withEnvFile = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, exec: () => '', env: sessionEnv() });
    assert.equal(withEnvFile.envFile, true);
    assert.match(L.colocatedAdvisoryLines(withEnvFile).at(-1), /this checkout has a \.env, which a test can still read/);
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

test('it stops at its own budget and cannot push the run past the 25 minute limit', () => {
  const f = fixture({ 'tests/unit/a.test.mjs': PASSES, 'tests/unit/b.test.mjs': PASSES, 'tests/unit/c.test.mjs': PASSES });
  try {
    // A clock that jumps 100 s per look: the batch fails, then the budget is gone before the per-file runs finish.
    let clock = 0;
    const timeouts = [];
    const exec = (cmd, args, opts) => { timeouts.push(opts.timeout); throw Object.assign(new Error('exit 1'), { status: 1, stdout: 'not ok 1 - x\n' }); };
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, exec, env: sessionEnv(), budgetMs: 180_000, now: () => (clock += 50_000) });
    // deadline = 50 s + 180 s; each look at the clock costs 50 s: 130 s left (capped at 120), then 80, then 30, then none.
    assert.deepEqual(timeouts, [120_000, 80_000, 30_000], 'each run gets at most what is left, and the fourth never starts');
    assert.ok(r.notJudged.length >= 1, 'files it never reached are reported as not judged');
    assert.equal(L.colocatedAdvisoryLines(r).some((l) => /hold up/.test(l)), false);
  } finally { f.done(); }
  assert.equal(L.colocatedBudgetMs(25 * 60_000, 5 * 60_000), 180_000);
  assert.equal(L.colocatedBudgetMs(25 * 60_000, 23.5 * 60_000), 30_000);
  assert.ok(L.colocatedBudgetMs(25 * 60_000, 24.5 * 60_000) < 15_000);
  // No time left: it says so and runs nothing. A crash inside it is a line, never an exception or a verdict.
  const logs = [];
  let ran = 0;
  assert.equal(L.printColocatedAdvisory({ root: ROOT, base: 'B', head: 'H', usedMs: 24.5 * 60_000, log: (l) => logs.push(l), run: () => { ran++; return { files: [] }; }, env: {}, tracked: () => '' }), undefined);
  assert.equal(ran, 0);
  assert.match(logs[0], /not tried the way the Land job runs them \(no time left in the budget\)/);
  assert.equal(L.printColocatedAdvisory({ root: ROOT, base: 'B', head: 'H', usedMs: 0, log: (l) => logs.push(l), run: () => { throw new Error('boom'); }, env: {}, tracked: () => '' }), undefined);
  assert.match(logs[1], /was not tried here \(boom\)/);
  let budgetSeen = null;
  L.printColocatedAdvisory({ root: ROOT, base: 'B', head: 'H', usedMs: 23.5 * 60_000, log: () => {}, run: (o) => { budgetSeen = o.budgetMs; return { files: [], warnings: [], notJudged: [] }; }, env: {}, tracked: () => '' });
  assert.equal(budgetSeen, 30_000, 'the remaining budget is passed down');
  L.printColocatedAdvisory({ root: ROOT, base: 'B', head: 'H', usedMs: 0, log: () => { throw new Error('must not print'); }, run: () => { throw new Error('must not run'); }, env: { LAND_LOCAL_COLOCATED_DISABLE: '1' } });
});

test('a batch that could not be judged is never reported as holding up, even when each file passes alone', () => {
  const f = fixture({ 'tests/unit/a.test.mjs': PASSES, 'tests/unit/b.test.mjs': PASSES });
  try {
    let n = 0;
    const killed = [];
    // The batch times out (two files that deadlock only together); each file alone passes.
    const exec = (cmd, args, opts) => {
      assert.equal(opts.detached, true, 'each run leads its own process group');
      if (n++ === 0) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', pid: 4242 });
      return '';
    };
    const r = L.landColocatedAdvisory({ root: f.root, base: 'B', head: 'H', FT: f.FT, exec, kill: (pid, sig) => killed.push([pid, sig]), env: sessionEnv() });
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.notJudged, ['the 2 files run together']);
    // Neither file is in a gate here, yet a batch that was not judged is reported once, not also as 'unproven'.
    assert.deepEqual(r.unproven, []);
    assert.equal(L.colocatedAdvisoryLines(r).some((l) => /hold up/.test(l)), false);
    assert.deepEqual(killed, [[-4242, 'SIGKILL']], 'the timed-out run\'s whole process group is killed, not only its first process');
  } finally { f.done(); }
});

test('a test that rewrites a tracked file is reported, since these runs happen in the real checkout', () => {
  const logs = [];
  const states = [' M data/already-dirty.json\n', ' M data/already-dirty.json\n M data/shows.json\n'];
  L.printColocatedAdvisory({ root: ROOT, base: 'B', head: 'H', usedMs: 0, log: (l) => logs.push(l), env: {}, tracked: () => states.shift(),
    run: () => ({ files: ['t.test.mjs'], warnings: [], notes: [], notJudged: [] }) });
  assert.equal(logs.length, 2);
  assert.match(logs[1], /note, running the changed tests modified tracked file\(s\): data\/shows\.json\. Restore them/);
  assert.doesNotMatch(logs[1], /already-dirty/, 'only what the step itself changed');
  const quiet = [];
  L.printColocatedAdvisory({ root: ROOT, base: 'B', head: 'H', usedMs: 0, log: (l) => quiet.push(l), env: {}, tracked: () => '', run: () => ({ files: ['t.test.mjs'], warnings: [], notes: [], notJudged: [] }) });
  assert.equal(quiet.length, 1);
});

test('nothing changed that the Land job would run: no command, no lines', () => {
  let ran = 0;
  const FT = { changedFiles: () => ['README.md'], colocatedTests: () => [] };
  const r = L.landColocatedAdvisory({ root: ROOT, base: 'B', head: 'H', FT, exec: () => { ran++; } });
  assert.deepEqual(r, { files: [], warnings: [], notes: [], notJudged: [], unproven: [], envFile: false });
  assert.equal(ran, 0);
  assert.deepEqual(L.colocatedAdvisoryLines(r), []);
  // A diff git could not compute (shallow clone) is the same: nothing to run.
  assert.deepEqual(L.landColocatedAdvisory({ root: ROOT, base: 'B', head: 'H', FT: { changedFiles: () => null, colocatedTests: () => { throw new Error('unreachable'); } } }).files, []);
});

test('the file list comes from land.js\'s own selection, and main calls the step without touching the verdict', () => {
  // Real selection on this repo: a changed never-CI live test and the test beside a changed lib file.
  const picked = realFT.colocatedTests(ROOT, ['tests/live/codex-lane-alarm-clean.test.mjs', 'scripts/lib/check-paths.js']).map((c) => c.file);
  assert.ok(picked.includes('tests/live/codex-lane-alarm-clean.test.mjs'), 'a changed test in no CI gate is selected');
  assert.ok(picked.includes('scripts/lib/check-paths.test.mjs'), 'the test beside a changed source file is selected');
  const src = fs.readFileSync(path.join(ROOT, 'scripts/lib/land-local-check.js'), 'utf8');
  const calls = src.match(/^\s+printColocatedAdvisory\(\{ root: ROOT, base, head, usedMs: process\.uptime\(\) \* 1000[^\n]*\);$/gm) || [];
  assert.equal(calls.length, 1, 'the main path calls it once, as a bare statement (no value used); the mutex-timeout fallback keeps its own load rules');
  const fn = src.slice(src.indexOf('function printColocatedAdvisory('), src.indexOf('// The synchronous checker cannot service a timer'));
  assert.doesNotMatch(fn, /return\s+\S/, 'it returns nothing, so no caller can turn it into a verdict');
});
