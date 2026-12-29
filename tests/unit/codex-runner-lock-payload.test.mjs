// BRO-10280: the run lock's commits carry only .github and vercel.json, and the lock protocol
// behaves as before. Drives the real takeLock/refreshLock/releaseLock in a child process whose
// GIT_DIR is a blob:none clone of a local fixture: no network, no real lock ref, no live worker.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { lockTreeInput, slotNames } = require('../../scripts/lib/codex-runner.js');
const RUNNER = require.resolve('../../scripts/codex/daily-runner.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-payload-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

// Nothing inherited may point git (or the runner) at the real repo or a proxy.
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|CODEX_|HTTPS?_PROXY$|https?_proxy$)/.test(k)));
Object.assign(CLEAN, {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
});
const g = (cwd, ...args) => execFileSync('git', args, { cwd, env: CLEAN, encoding: 'utf8' }).trim();

function write(dir, file, text) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}
function commit(dir, files) {
  for (const [f, t] of Object.entries(files)) write(dir, f, t);
  g(dir, 'add', '-A'); g(dir, 'commit', '-qm', 'x'); g(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
}
let n = 0;
/** origin (bare, allows partial clone), a writer checkout, and a blob:none clone the runner works in. */
function fixture({ vercel = true } = {}) {
  const dir = path.join(TMP, String(n++));
  const origin = path.join(dir, 'origin.git'), seed = path.join(dir, 'seed'), clone = path.join(dir, 'clone');
  fs.mkdirSync(seed, { recursive: true });
  g(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  // The nulled global config above hides CI's settings: keep receive-pack from spawning maintenance.
  for (const [k, v] of [['gc.auto', '0'], ['gc.autoDetach', 'false'], ['maintenance.auto', 'false'], ['receive.autogc', 'false']]) g(origin, 'config', k, v);
  g(origin, 'config', 'uploadpack.allowFilter', 'true');
  g(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  g(seed, 'init', '-q', '-b', 'main'); g(seed, 'remote', 'add', 'origin', origin);
  commit(seed, { '.github/workflows/a.yml': 'on: push\n', 'src/big.txt': 'site\n', ...(vercel ? { 'vercel.json': '{"git":{"deploymentEnabled":false}}\n' } : {}) });
  g(dir, 'clone', '-q', '--filter=blob:none', `file://${origin}`, clone);
  return { dir, origin, seed, clone };
}
/** Run `body` (with R = the runner module) in a child bound to the fixture clone; returns its JSON result. */
function run(fx, body, env = {}) {
  assert.equal(g(fx.clone, 'remote', 'get-url', 'origin'), `file://${fx.origin}`);
  const code = `const R = require(${JSON.stringify(RUNNER)});\nconst out = (() => { ${body} })();\nprocess.stdout.write('\\nRESULT ' + JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8', timeout: 120_000,
    env: { ...CLEAN, GIT_DIR: path.join(fx.clone, '.git'), GIT_WORK_TREE: fx.clone, CODEX_RUNNER_LOG_DIR: path.join(fx.dir, 'logs'), CODEX_RUNNER_LOCK_REF: 'refs/heads/codex-runner-locktest', ...env },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return { ...JSON.parse(r.stdout.split('\nRESULT ').pop()), log: r.stdout + r.stderr };
}
const REF = 'refs/heads/codex-runner-locktest';
const names = (fx, ref = REF) => g(fx.origin, 'ls-tree', '--name-only', ref).split('\n');
const subject = (fx, ref = REF) => g(fx.origin, 'log', '-1', '--format=%s', ref);
/** A lock stamp as an older runner wrote it: main's whole tree, no parent. */
function oldStamp(fx, msg, minutesAgo, ref = REF) {
  const date = `${Math.floor(Date.now() / 1000) - minutesAgo * 60} +0000`;
  const sha = execFileSync('git', ['commit-tree', 'main^{tree}', '-m', msg], { cwd: fx.seed, encoding: 'utf8', env: { ...CLEAN, GIT_COMMITTER_DATE: date } }).trim();
  g(fx.seed, 'push', '-q', '-f', 'origin', `${sha}:${ref}`);
}

test('lockTreeInput takes exactly the two entries, in their expected kinds', () => {
  const a = 'a'.repeat(40);
  const good = `040000 tree ${a}\t.github\n100644 blob ${a}\tvercel.json\n`;
  assert.equal(lockTreeInput(good), good);
  for (const bad of ['', `040000 tree ${a}\t.github\n`, good.replace('100644', '120000'), good.replace('040000 tree', '100644 blob'), `${good}100644 blob ${a}\textra\n`]) {
    assert.equal(lockTreeInput(bad), null, bad);
  }
});

test('take, renew and release push parentless commits holding only .github and vercel.json', () => {
  const fx = fixture();
  // main moves after the clone, so the clone does not hold the new blobs.
  commit(fx.seed, { 'vercel.json': '{"git":{"deploymentEnabled":false},"v":2}\n', '.github/workflows/a.yml': 'on: push # 2\n' });
  const out = run(fx, `const taken = R.takeLock(); const a = R.readLock(); const renewed = R.refreshLock(); const b = R.readLock(); return { taken, renewed, a, b };`);
  assert.equal(out.taken, null, out.log);
  assert.equal(out.renewed, true);
  for (const l of [out.a, out.b]) { assert.match(l.subject, /^locked /); assert.match(l.body, /^Run: /m); assert.ok(l.run); }
  assert.deepEqual(names(fx), ['.github', 'vercel.json']);
  assert.equal(g(fx.origin, 'rev-parse', `${REF}:vercel.json`), g(fx.origin, 'rev-parse', 'main:vercel.json'));
  assert.equal(g(fx.origin, 'log', '--format=%H', REF).split('\n').length, 1, 'parentless');
  assert.doesNotMatch(out.log, /minimal tree unavailable/);
  assert.match(out.log, /phase=lock-commit end ms=\d+/);
  assert.match(out.log, /phase=lock-push end ms=\d+/);
  run(fx, `R.takeLock(); R.releaseLock(); return {};`, {});
  assert.equal(subject(fx), out.b.subject, 'a second run does not take or release a held lock');
});

test('release, then an older full-tree stamp: fresh is refused, stale is taken over with its cards', () => {
  const fx = fixture();
  run(fx, `R.takeLock(); R.releaseLock(); return {};`);
  assert.equal(subject(fx), 'unlocked');
  assert.deepEqual(names(fx), ['.github', 'vercel.json']);
  oldStamp(fx, 'locked 2026-01-01T00:00:00.000Z cards=BRO-1', 5);
  assert.match(run(fx, `return { why: R.takeLock() };`).why, /another run holds the lock/);
  oldStamp(fx, 'locked 2026-01-01T00:00:00.000Z cards=BRO-1', 120);
  assert.equal(run(fx, `return { why: R.takeLock() };`).why, null);
  assert.match(subject(fx), /^locked \S+ cards=BRO-1$/);
});

test('a renewal after another run moved the lock is rejected and leaves their stamp', () => {
  const fx = fixture();
  const out = run(fx, `R.takeLock();
    require('child_process').execFileSync('git', ['push', '-q', '-f', 'origin', 'origin/main:' + process.env.CODEX_RUNNER_LOCK_REF]);
    return { renewed: R.refreshLock() };`);
  assert.equal(out.renewed, false, out.log);
  assert.equal(g(fx.origin, 'rev-parse', REF), g(fx.origin, 'rev-parse', 'main'));
});

test('an unreachable remote takes nothing', () => {
  const fx = fixture();
  fs.renameSync(fx.origin, `${fx.origin}.gone`);
  assert.match(run(fx, `return { why: R.takeLock() };`).why, /cannot fetch main|lock unreadable/);
});

test('without vercel.json the stamp falls back to main\'s whole tree, and says so', () => {
  const fx = fixture({ vercel: false });
  const out = run(fx, `return { why: R.takeLock() };`);
  assert.equal(out.why, null, out.log);
  assert.deepEqual(names(fx), ['.github', 'src']);
  assert.match(out.log, /minimal tree unavailable/);
});

test('every slot lock ref takes the minimal tree', () => {
  const fx = fixture();
  for (const k of [0, 1, 2, 3, 4]) {
    const ref = slotNames(k).lockRef;
    assert.equal(run(fx, `return { why: R.takeLock() };`, { CODEX_RUNNER_LOCK_REF: ref }).why, null, ref);
    assert.deepEqual(names(fx, ref), ['.github', 'vercel.json'], ref);
  }
});
