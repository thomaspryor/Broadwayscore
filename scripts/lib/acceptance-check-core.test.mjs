import { mkdtempSync as __bro8124Mk, rmSync as __bro8124Rm } from 'node:fs';
import { tmpdir as __bro8124Tmp } from 'node:os';
// BRO-8124/BRO-8815: checkoutInUse -> hasLiveLease must not read the real
// data/audit/job-leases (live-data-lane); point it at an empty fixture dir.
if (!process.env.BSC_JOB_LEASE_ROOT) {
  process.env.BSC_JOB_LEASE_ROOT = __bro8124Mk(`${__bro8124Tmp()}/lease-fixture-`);
  const __leaseDir = process.env.BSC_JOB_LEASE_ROOT;
  process.on('exit', () => { try { __bro8124Rm(__leaseDir, { recursive: true, force: true }); } catch { /* best-effort */ } });
}
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { runVerify, zeroPassingTests } = require('./acceptance-check-core.js');

function tmpCheckout() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-check-core-test-'));
}

// BRO-3446: --allow-phantom-path (or a since-renamed/deleted file) can freeze
// an acceptance command naming a path that was never created. isSafeCheckCommand
// only validates shape, so the command reaches runVerify, node exits non-zero
// on the missing module, and the pre-fix behaviour reported `fail` — read by
// the nightly recheck as "this card's fix no longer works" for a card whose
// fix is correct and live. This must report `unverifiable` instead.
test('BRO-3446: a command naming a path absent from the checkout is unverifiable, not fail', () => {
  const cwd = tmpCheckout();
  try {
    const out = runVerify(cwd, 'node --test tests/unit/does-not-exist.test.mjs', { attempts: 1 });
    assert.equal(out.status, 'unverifiable');
    assert.match(out.detail, /tests\/unit\/does-not-exist\.test\.mjs/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-3446: the guard does not mask a real failure once the path exists', () => {
  const cwd = tmpCheckout();
  try {
    fs.mkdirSync(path.join(cwd, 'tests/unit'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, 'tests/unit/broken.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('broken', () => { assert.equal(1, 2); });\n",
    );
    const out = runVerify(cwd, 'node --test tests/unit/broken.test.mjs', { attempts: 1 });
    assert.equal(out.status, 'fail');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-3446: a command whose path DOES exist still runs and can pass', () => {
  const cwd = tmpCheckout();
  try {
    fs.mkdirSync(path.join(cwd, 'tests/unit'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, 'tests/unit/ok.test.mjs'),
      "import test from 'node:test';\ntest('ok', () => {});\n",
    );
    const out = runVerify(cwd, 'node --test tests/unit/ok.test.mjs', { attempts: 1 });
    assert.equal(out.status, 'pass');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// BRO-4523: a test file whose every test skips exits 0 and proved nothing.
test('BRO-4523: a test file whose tests all skip is unverifiable, not pass', () => {
  const cwd = tmpCheckout();
  try {
    fs.mkdirSync(path.join(cwd, 'tests/unit'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, 'tests/unit/skipped.test.mjs'),
      "import test from 'node:test';\ntest('needs a key', { skip: 'no key' }, () => {});\n",
    );
    const out = runVerify(cwd, 'node --test tests/unit/skipped.test.mjs', { attempts: 1 });
    assert.equal(out.status, 'unverifiable');
    assert.match(out.detail, /no passing tests/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-4523: zeroPassingTests reads the last summary line, either reporter', () => {
  assert.equal(zeroPassingTests('# tests 1\n# pass 0\n# skipped 1\n'), true);
  assert.equal(zeroPassingTests('ℹ tests 2\nℹ pass 0\nℹ skipped 2\n'), true);
  assert.equal(zeroPassingTests('# tests 3\n# pass 3\n'), false);
  assert.equal(zeroPassingTests('# Subtest: x\n# pass 0\n# pass 4\n'), false);
  // no summary at all (custom reporter, non-node command): never downgraded
  assert.equal(zeroPassingTests('all good\n'), false);
  assert.equal(zeroPassingTests(''), false);
});

// BRO-4241: the shallow clone's "can't deepen" failure falls back to a
// standalone clone; BRO-4956: so does a lock still held after the backoff.
// Timeouts and pinned shas fail as before.
test('shouldCloneAfterFetchFailure: unshallow or lock contention, never pinned or timed out', () => {
  const { shouldCloneAfterFetchFailure } = require('./acceptance-check-core.js');
  const unshallow = Object.assign(new Error('Command failed: git fetch --deepen=200 origin main'), { stderr: Buffer.from('fatal: error in object: unshallow 3d8ddac0cc42d7f7e400eafe9bc0405097075768\n') });
  assert.equal(shouldCloneAfterFetchFailure(unshallow, null), true);
  assert.equal(shouldCloneAfterFetchFailure(unshallow, 'abc123'), false);
  const timedOut = Object.assign(new Error('spawnSync git ETIMEDOUT'), { signal: 'SIGTERM', stderr: Buffer.from('unshallow') });
  assert.equal(shouldCloneAfterFetchFailure(timedOut, null), false);
  const lock = Object.assign(new Error('Command failed'), { stderr: Buffer.from("fatal: Unable to create '/x/.git/shallow.lock': File exists.") });
  assert.equal(shouldCloneAfterFetchFailure(lock, null), true);
  assert.equal(shouldCloneAfterFetchFailure(lock, 'abc123'), false);
  const refLock = Object.assign(new Error('Command failed'), { stderr: Buffer.from("error: cannot lock ref 'refs/remotes/origin/main': Unable to create '/x/.git/refs/remotes/origin/main.lock': File exists.") });
  assert.equal(shouldCloneAfterFetchFailure(refLock, null), true);
  const offline = Object.assign(new Error('Command failed'), { stderr: Buffer.from('fatal: unable to access: Could not resolve host: github.com') });
  assert.equal(shouldCloneAfterFetchFailure(offline, null), false);
  assert.equal(shouldCloneAfterFetchFailure(null, null), false);
});

// BRO-4830: the Done gate copies core data out of the local data clone; a
// stale clone made correct cards fail on old data. Fixture: bare origin +
// data clone (symlinked into a code repo's data/) so the real helpers run.
const { makeFreshCheckout, removeCheckout } = require('./acceptance-check-core.js');
const { refreshDataClone, decideRefresh } = require('./data-clone-refresh.js');
const { skipForStorageDeferral } = require('./storage-deferral-skip.js');
// BRO-8815: null (after t.skip) when the Mac's disk budget refuses the checkout.
function freshOrSkip(t, opts) {
  try { return makeFreshCheckout(opts); } catch (e) { if (skipForStorageDeferral(t, e)) return null; throw e; }
}
import { execFileSync } from 'node:child_process';

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const GIT_ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro4830-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const dataClone = path.join(root, 'data-clone');
  const codeOrigin = path.join(root, 'code-origin.git');
  const repo = path.join(root, 'repo');
  sh(root, 'init', '--bare', '-b', 'main', origin);
  sh(root, 'init', '-b', 'main', seed);
  fs.writeFileSync(path.join(seed, 'shows.json'), '{"v":1}');
  sh(seed, 'add', '.'); sh(seed, ...GIT_ID, 'commit', '-m', 'v1');
  sh(seed, 'push', origin, 'main');
  sh(root, 'clone', origin, dataClone);
  // code repo whose data/shows.json symlinks into the data clone
  sh(root, 'init', '--bare', '-b', 'main', codeOrigin);
  sh(root, 'init', '-b', 'main', repo);
  fs.writeFileSync(path.join(repo, 'README'), 'x');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'data/\nnode_modules\n');
  sh(repo, 'add', '.'); sh(repo, ...GIT_ID, 'commit', '-m', 'init');
  sh(repo, 'remote', 'add', 'origin', codeOrigin); sh(repo, 'push', 'origin', 'main');
  fs.mkdirSync(path.join(repo, 'data'));
  fs.symlinkSync(path.join(dataClone, 'shows.json'), path.join(repo, 'data', 'shows.json'));
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const advance = (v) => {
    fs.writeFileSync(path.join(seed, 'shows.json'), `{"v":${v}}`);
    sh(seed, ...GIT_ID, 'commit', '-am', `v${v}`); sh(seed, 'push', origin, 'main');
  };
  return { root, repo, dataClone, advance };
}

function copiedShows(co) { return fs.readFileSync(path.join(co.wt, 'data', 'shows.json'), 'utf8'); }

test('owned acceptance checkouts are cleaned on normal exit and termination', (t) => {
  const f = fixture();
  try {
    for (const signal of ['', 'SIGTERM']) {
      const program = `
        const { makeFreshCheckout } = require(process.argv[1]);
        const co = makeFreshCheckout({ repo: process.argv[2], prefix: 'acceptance-check-' });
        console.log(JSON.stringify({ dir: co.dir, wt: co.wt }));
        if (process.argv[3]) process.kill(process.pid, process.argv[3]);
      `;
      const result = require('node:child_process').spawnSync(process.execPath, [
        '-e', program, require.resolve('./acceptance-check-core.js'), f.repo, signal,
      ], { encoding: 'utf8', timeout: 20000 });
      assert.ok(!result.error, String(result.error));
      if (!result.stdout.trim() && skipForStorageDeferral(t, result)) return;
      const co = JSON.parse(result.stdout.trim().split('\n').at(-1));
      assert.equal(fs.existsSync(co.dir), false, result.stderr);
      assert.ok(!sh(f.repo, 'worktree', 'list').includes(co.wt));
    }
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-4830: stale-but-clean data clone is fast-forwarded BEFORE the copy', (t) => {
  const f = fixture();
  try {
    f.advance(2);
    const co = freshOrSkip(t, { repo: f.repo, prefix: 'bro4830-co-' });
    if (!co) return;
    try {
      assert.equal(copiedShows(co), '{"v":2}');
      assert.equal(co.dataClone.status, 'fast-forwarded');
      assert.equal(co.prepared, true);
    } finally { removeCheckout(co); }
  } finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('BRO-4830: a stale DIRTY data clone is untouched and the checkout is unverifiable, never fail', (t) => {
  const f = fixture();
  try {
    f.advance(2);
    fs.writeFileSync(path.join(f.dataClone, 'shows.json'), '{"v":"local-edit"}');
    const co = freshOrSkip(t, { repo: f.repo, prefix: 'bro4830-co-' });
    if (!co) return;
    try {
      assert.equal(co.dataClone.status, 'unsafe');
      assert.equal(co.prepared, false);
      assert.equal(fs.readFileSync(path.join(f.dataClone, 'shows.json'), 'utf8'), '{"v":"local-edit"}');
      const out = runVerify(co.wt, 'node --test tests/unit/x.test.mjs', { attempts: 1, prepared: co.prepared });
      assert.equal(out.status, 'unverifiable');
      // BRO-5332: the refusal names the dirty file, not a generic sentence.
      assert.match(co.dataClone.detail, /uncommitted changes \(shows\.json\)/);
      const named = runVerify(co.wt, 'node --test tests/unit/x.test.mjs', { attempts: 1, prepared: co.prepared, unpreparedReason: co.unpreparedReason });
      assert.equal(named.status, 'unverifiable');
      assert.match(named.detail, /checkout not prepared \(data clone .*\(shows\.json\)/);
    } finally { removeCheckout(co); }
  } finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('BRO-5784: a data clone torn by a killed fast-forward (files already hold origin/main bytes) is healed and advanced', () => {
  const f = fixture();
  try {
    f.advance(2);
    fs.writeFileSync(path.join(f.dataClone, 'shows.json'), '{"v":2}'); // origin/main's bytes, HEAD/index still old
    const r = refreshDataClone(f.repo, { memoize: false });
    assert.equal(r.status, 'fast-forwarded', r.detail);
    assert.equal(fs.readFileSync(path.join(f.dataClone, 'shows.json'), 'utf8'), '{"v":2}');
  } finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('BRO-5332: a failed ff-merge reports git\'s error line, not "Command failed"', () => {
  const f = fixture();
  try {
    // upstream adds new.json; an untracked new.json in the clone blocks the ff
    const seed = path.join(f.root, 'seed');
    fs.writeFileSync(path.join(seed, 'new.json'), '{"up":1}');
    sh(seed, 'add', '.'); sh(seed, ...GIT_ID, 'commit', '-m', 'add new'); sh(seed, 'push', path.join(f.root, 'origin.git'), 'main');
    fs.writeFileSync(path.join(f.dataClone, 'new.json'), '{"local":1}');
    const r = refreshDataClone(f.repo, { memoize: false });
    assert.equal(r.status, 'unsafe');
    assert.match(r.detail, /ff-only merge failed: error: .*untracked/);
    assert.doesNotMatch(r.detail, /Command failed/);
    assert.equal(fs.readFileSync(path.join(f.dataClone, 'new.json'), 'utf8'), '{"local":1}');
  } finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('BRO-5332: unpreparedReason names a missing node_modules', (t) => {
  const f = fixture();
  try {
    fs.rmSync(path.join(f.repo, 'node_modules'), { recursive: true, force: true });
    const co = freshOrSkip(t, { repo: f.repo, prefix: 'bro5332-co-' });
    if (!co) return;
    try {
      if (co.prepared) return; // install root resolved elsewhere: nothing to assert
      assert.match(co.unpreparedReason, /no node_modules/);
    } finally { removeCheckout(co); }
  } finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('BRO-4830: refreshDataClone states: current, diverged=unsafe, missing=skipped, once per process', () => {
  const f = fixture();
  try {
    assert.equal(refreshDataClone(f.repo, { memoize: false }).status, 'current');
    f.advance(2);
    // local commit makes the clone ahead AND behind
    fs.writeFileSync(path.join(f.dataClone, 'local.txt'), 'x');
    sh(f.dataClone, 'add', '.'); sh(f.dataClone, ...GIT_ID, 'commit', '-m', 'local');
    assert.equal(refreshDataClone(f.repo, { memoize: false }).status, 'unsafe');
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'bro4830-nodata-'));
    const savedEnv = process.env.BSC_DATA_REPO; delete process.env.BSC_DATA_REPO;
    try { assert.equal(refreshDataClone(bare).status, 'skipped'); } finally { if (savedEnv !== undefined) process.env.BSC_DATA_REPO = savedEnv; }
    fs.rmSync(bare, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    // memoized: a second call returns the same object without re-fetching
    const a = refreshDataClone(f.repo); const b = refreshDataClone(f.repo);
    assert.equal(a, b);
  } finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('BRO-4830: decideRefresh policy table', () => {
  assert.equal(decideRefresh({ behind: false, headInOrigin: true, originInHead: true, dirty: true }), 'current');
  assert.equal(decideRefresh({ behind: true, headInOrigin: true, originInHead: false, dirty: false }), 'fast-forward');
  assert.equal(decideRefresh({ behind: true, headInOrigin: true, originInHead: false, dirty: true }), 'unsafe');
  assert.equal(decideRefresh({ behind: true, headInOrigin: false, originInHead: false, dirty: false }), 'unsafe');
});

// BRO-4830 prevention: runVerify defaults prepared=true, so a caller that
// takes a makeFreshCheckout() result but omits `prepared` silently grades an
// unprepared (stale-data / no node_modules) checkout as pass/fail. Every
// script that uses both must reference the checkout's `prepared` flag.
test('BRO-4830: every script combining makeFreshCheckout + runVerify passes/gates on prepared', () => {
  const dir = path.dirname(path.dirname(new URL(import.meta.url).pathname));
  const offenders = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(dir, name), 'utf8');
    if (!/\bmakeFreshCheckout\b|\bfreshCheckout\b/.test(src) || !/\brunVerify\(/.test(src)) continue;
    if (!/\.prepared\b|\bprepared[:,]/.test(src)) offenders.push(name);
  }
  assert.deepEqual(offenders, []);
});

test('BRO-4830: ff-only merge failure on a known-behind clone is unsafe, unknown is not memoized', () => {
  const f = fixture();
  try {
    f.advance(2);
    // an untracked file that the incoming commit would create blocks the ff merge
    fs.writeFileSync(path.join(f.dataClone, 'new.json'), 'local');
    const seed = path.join(f.root, 'seed');
    fs.writeFileSync(path.join(seed, 'new.json'), 'remote');
    sh(seed, 'add', '.'); sh(seed, ...GIT_ID, 'commit', '-m', 'add new'); sh(seed, 'push', path.join(f.root, 'origin.git'), 'main');
    const r = refreshDataClone(f.repo, { memoize: false });
    assert.equal(r.status, 'unsafe');
    assert.match(r.detail, /ff-only merge failed/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

// BRO-4956: a ref lock held by another fetch in the same clone (cloud board
// workers run two lanes in one repo) must not refuse a Done close. After the
// backoff an unpinned caller gets a standalone clone; a pinned one still throws.
test('BRO-4956: a held fetch lock falls back to a standalone clone, never for a pinned sha', (t) => {
  const f = fixture();
  try {
    const other = path.join(f.root, 'other');
    sh(f.root, 'clone', sh(f.repo, 'remote', 'get-url', 'origin'), other);
    fs.writeFileSync(path.join(other, 'README'), 'y');
    sh(other, ...GIT_ID, 'commit', '-am', 'advance'); sh(other, 'push', 'origin', 'main');
    const lock = path.join(f.repo, '.git', 'refs', 'remotes', 'origin', 'main.lock');
    fs.writeFileSync(lock, '');
    const co = freshOrSkip(t, { repo: f.repo, prefix: 'bro4956-co-', lockRetryDelaysMs: [0, 0] });
    if (!co) return;
    try {
      assert.equal(co.standalone, true);
      assert.equal(fs.readFileSync(path.join(co.wt, 'README'), 'utf8'), 'y');
    } finally { removeCheckout(co); }
    assert.ok(fs.existsSync(lock), 'the other process\'s lock is never removed');
    const pinned = sh(f.repo, 'rev-parse', 'HEAD');
    let pinnedErr = null;
    try { makeFreshCheckout({ repo: f.repo, prefix: 'bro4956-co-', sha: pinned, lockRetryDelaysMs: [0] }); } catch (e) { pinnedErr = e; }
    if (skipForStorageDeferral(t, pinnedErr)) return;
    assert.ok(pinnedErr, 'a pinned sha must throw on a held lock');
    assert.match(String(pinnedErr.message), /\.lock': File exists/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

// BRO-7138: a check that fails on something the check machine withholds by
// design (checksEnv strips every token) fails every night whatever the fix's
// state. It must read as unverifiable with a named cause, not as "the fix broke".
test('BRO-7138: a fail on a withheld credential is unverifiable + envCause', () => {
  const cwd = tmpCheckout();
  try {
    fs.mkdirSync(path.join(cwd, 'tests/unit'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'tests/unit/needs-key.test.mjs'),
      "import test from 'node:test';\ntest('ux', () => { throw new Error('FAIL UX resolution: LINEAR_API_KEY not set in .env or environment'); });\n");
    const out = runVerify(cwd, 'node --test tests/unit/needs-key.test.mjs', { attempts: 1 });
    assert.equal(out.status, 'unverifiable');
    assert.equal(out.envCause, 'credential-withheld');
    assert.match(out.detail, /^could not run here \(credential-withheld\)/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// BRO-7138 (BRO-5814, BRO-6595, 3b8637c5): a test CI runs under `npx tsx
// --test` was run under plain node and failed on its .ts import every night.
test('BRO-7138: a tsx-manifest test runs under tsx, and a real failure there stays fail', () => {
  const cwd = tmpCheckout();
  try {
    fs.mkdirSync(path.join(cwd, 'tests/unit'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    const nm = path.join(path.dirname(require.resolve('tsx')).split(`${path.sep}node_modules${path.sep}`)[0], 'node_modules');
    fs.symlinkSync(nm, path.join(cwd, 'node_modules'));
    fs.writeFileSync(path.join(cwd, 'src/val.ts'), 'export const val: number = 2;\n');
    fs.writeFileSync(path.join(cwd, 'tests/unit-test-manifest-tsx.txt'), 'tests/unit/ts.test.mjs\ntests/unit/ts-bad.test.mjs\n');
    fs.writeFileSync(path.join(cwd, 'tests/unit/ts.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { val } from '../../src/val';\ntest('ts', () => { assert.equal(val, 2); });\n");
    fs.writeFileSync(path.join(cwd, 'tests/unit/ts-bad.test.mjs'),
      "import test from 'node:test';\nimport { val } from '../../src/gone';\ntest('bad', () => {});\n");
    assert.equal(runVerify(cwd, 'node --test tests/unit/ts.test.mjs', { attempts: 1 }).status, 'pass');
    const bad = runVerify(cwd, 'node --test tests/unit/ts-bad.test.mjs', { attempts: 1 });
    assert.equal(bad.status, 'fail', bad.detail);
    assert.equal(bad.envCause, undefined);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// BRO-9646: a disk-free check run inside the checkout must be told how much the
// checkout itself took, or a low-disk card near its floor can never close.
test('BRO-9646: runVerify hands the checkout footprint to the child, and only when known', () => {
  const cwd = tmpCheckout();
  const write = (expected) => fs.writeFileSync(
    path.join(cwd, 'tests/unit/footprint.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" +
    `test('env', () => { assert.equal(process.env.BSC_CHECKOUT_FOOTPRINT_GIB, ${JSON.stringify(expected)}); });\n`,
  );
  const cmd = 'node --test tests/unit/footprint.test.mjs';
  try {
    fs.mkdirSync(path.join(cwd, 'tests/unit'), { recursive: true });
    write(undefined); // not a registered checkout: the variable is absent
    assert.equal(runVerify(cwd, cmd, { attempts: 1 }).status, 'pass');
    write('2.40');
    assert.equal(runVerify(cwd, cmd, { attempts: 1, footprintGiB: 2.4 }).status, 'pass');
    assert.equal(runVerify(cwd, cmd, { attempts: 1 }).status, 'fail');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// BRO-8773: `node --test` traps SIGTERM and exits 1, so its timeout arrives as {code:'ETIMEDOUT', status:1, signal:null}.
// Read as a failure, it made the nightly recheck reopen a finished card whose slow check never got to answer.
// `body` gets `attempt` (1, 2, ...), counted in a file because each attempt is a new process.
function runTimedTest(body, { attempts = 1, timeoutMs = 4000 } = {}) {
  const cwd = tmpCheckout();
  try {
    fs.mkdirSync(path.join(cwd, 'tests/unit'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'tests/unit/slow.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const counter = ${JSON.stringify(path.join(cwd, 'attempts'))};
fs.appendFileSync(counter, 'x');
const attempt = fs.readFileSync(counter, 'utf8').length;
const hang = () => new Promise((r) => setTimeout(r, 120000));
${body}
`);
    return runVerify(cwd, 'node --test tests/unit/slow.test.mjs', { attempts, timeoutMs });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test('BRO-8773: a node --test run cut off by the timeout is no verdict, in the words the timeout readers match', () => {
  const out = runTimedTest("test('fast', () => {}); test('slow', hang);");
  assert.equal(out.status, 'unverifiable');
  assert.match(out.detail, /^check killed by SIGTERM after 4000ms \(timeout/);
  assert.equal(require('./done-evidence-audit.js').isTimeoutResult(out), true);
  assert.equal(require('./recheck-retry.js').causeOfRecheckRow(out), 'timeout');
});

test('BRO-8773: a test that failed before the timeout is still a failure', () => {
  const out = runTimedTest("test('really broken', () => assert.equal(1, 2)); test('slow', hang);");
  assert.equal(out.status, 'fail');
  assert.match(out.detail, /really broken/);
});

test('BRO-8773: a failure on the first try survives a second try that times out', () => {
  const out = runTimedTest("test('really broken', attempt === 1 ? () => assert.equal(1, 2) : hang);", { attempts: 2 });
  assert.equal(out.status, 'fail');
  assert.match(out.detail, /really broken/);
});
