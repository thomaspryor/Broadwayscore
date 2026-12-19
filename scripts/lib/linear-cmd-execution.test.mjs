/**
 * linear-cmd-execution.test.mjs — makeVerifyCmdEvidence(), the real I/O
 * built for linear-done-gate.js's execution check (BRO-3885).
 *
 * Uses a LOCAL bare "origin" + working checkout (same pattern
 * tests/unit/done-evidence-verify.test.mjs's makeRepo() uses) so
 * makeFreshCheckout's `git fetch origin main` / `git worktree add` run for
 * real against a local remote — no network, no dependency on this repo's
 * own origin.
 */
import { mkdtempSync as __bro8124Mk, rmSync as __bro8124Rm } from 'node:fs';
import { tmpdir as __bro8124Tmp } from 'node:os';
// BRO-8124: checkoutInUse -> hasLiveLease must not read the real
// data/audit/job-leases (live-data-lane); point it at an empty fixture dir.
if (!process.env.BSC_JOB_LEASE_ROOT) {
  process.env.BSC_JOB_LEASE_ROOT = __bro8124Mk(`${__bro8124Tmp()}/lease-fixture-`);
  const __leaseDir = process.env.BSC_JOB_LEASE_ROOT;
  process.on('exit', () => { try { __bro8124Rm(__leaseDir, { recursive: true, force: true }); } catch { /* best-effort */ } });
}
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { makeVerifyCmdEvidence, DEFAULT_TIMEOUT_MS, VERIFY_ATTEMPTS } = require(path.join(REPO, 'scripts/lib/linear-cmd-execution.js'));
const { VERDICTS } = require(path.join(REPO, 'scripts/lib/close-time-verify.js'));
const { skipForStorageDeferral } = require(path.join(REPO, 'scripts/lib/storage-deferral-skip.js'));

// withNodeModules: acceptance-check-core.js's makeFreshCheckout only links
// node_modules if the repo it's pointed at HAS one (prepareCheckWorkdir
// symlinks repoRoot/node_modules into the fresh checkout) — without it,
// runVerify reports EVERY command 'unverifiable' before ever looking at the
// command itself ("checkout has no node_modules"), which would make tests 1-3
// below indistinguishable from the dedicated unverifiable test at the bottom.
// An EMPTY node_modules dir is enough to satisfy the existence check.
function makeRepo({ withNodeModules = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'linear-cmd-execution-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  const git = (...a) => execFileSync('git', a, { cwd: work, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  git('remote', 'add', 'origin', origin);
  if (withNodeModules) fs.mkdirSync(path.join(work, 'node_modules'));
  // BRO-8124: like the real repo, ignore node_modules. Without this the
  // node_modules symlink prepareCheckWorkdir adds makes every checkout read
  // dirty, removeCheckout keeps it, t.after then deletes this repo under it,
  // and each run of this file leaked 3 orphan linear-done-verify-* dirs.
  // info/exclude is shared by linked worktrees, so no commit is needed.
  fs.appendFileSync(path.join(work, '.git', 'info', 'exclude'), '\nnode_modules\n');
  return { root, work, git };
}

test('makeVerifyCmdEvidence: a real PASSING command on origin/main is allowed', (t) => {
  const { root, work, git } = makeRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  fs.mkdirSync(path.join(work, 'tests/unit'), { recursive: true });
  fs.writeFileSync(path.join(work, 'tests/unit/ok.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  git('add', '-A');
  git('commit', '-q', '-m', 'add passing test');
  git('push', '-q', 'origin', 'main');

  const verifyCmdEvidence = makeVerifyCmdEvidence({ repo: work, log: () => {} });
  const result = verifyCmdEvidence('node --test tests/unit/ok.test.mjs');
  if (skipForStorageDeferral(t, result)) return; // BRO-8815
  assert.equal(result.allowed, true);
  assert.equal(result.verdict, VERDICTS.PASS);
  assert.ok(result.sha, 'reports the origin/main sha it checked out');
});

test('makeVerifyCmdEvidence: a real FAILING command on origin/main is refused', (t) => {
  const { root, work, git } = makeRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  fs.mkdirSync(path.join(work, 'tests/unit'), { recursive: true });
  fs.writeFileSync(
    path.join(work, 'tests/unit/broken.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('broken', () => { assert.equal(1, 2); });\n",
  );
  git('add', '-A');
  git('commit', '-q', '-m', 'add failing test');
  git('push', '-q', 'origin', 'main');

  const verifyCmdEvidence = makeVerifyCmdEvidence({ repo: work, log: () => {} });
  const result = verifyCmdEvidence('node --test tests/unit/broken.test.mjs');
  if (skipForStorageDeferral(t, result)) return; // BRO-8815
  assert.equal(result.allowed, false);
  assert.equal(result.verdict, VERDICTS.FAIL);
});

test('makeVerifyCmdEvidence: a command naming a path absent from origin/main is refused, not trusted', (t) => {
  const { root, work, git } = makeRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  fs.writeFileSync(path.join(work, 'a.txt'), 'a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('push', '-q', 'origin', 'main');

  const verifyCmdEvidence = makeVerifyCmdEvidence({ repo: work, log: () => {} });
  const result = verifyCmdEvidence('node --test tests/unit/never-created.test.mjs');
  if (skipForStorageDeferral(t, result)) return; // BRO-8815
  assert.equal(result.allowed, false);
  assert.equal(result.notOnMain, true);
});

// Codex adversarial finding (ship-check, BRO-3885): decideClose's own message
// for its 'unverifiable' verdict says "closing without a verdict" because
// close-time-verify.js fails OPEN there — this caller does not (a claimed
// command that could not even run is not done-evidence here). Reusing that
// message verbatim would tell an operator their refused close is proceeding.
// This checkout has no node_modules anywhere reachable (it is a throwaway
// bare repo, not this project), so runVerify reports 'unverifiable' for real.
test('makeVerifyCmdEvidence: an UNVERIFIABLE result is refused with a message that does not say "closing"', (t) => {
  const { root, work, git } = makeRepo({ withNodeModules: false });
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  fs.mkdirSync(path.join(work, 'tests/unit'), { recursive: true });
  fs.writeFileSync(path.join(work, 'tests/unit/ok.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('push', '-q', 'origin', 'main');

  const verifyCmdEvidence = makeVerifyCmdEvidence({ repo: work, log: () => {} });
  const result = verifyCmdEvidence('node --test tests/unit/ok.test.mjs');
  if (skipForStorageDeferral(t, result)) return; // BRO-8815
  assert.equal(result.allowed, false);
  assert.equal(result.verdict, VERDICTS.UNVERIFIABLE);
  assert.doesNotMatch(result.reason, /closing/i, 'the refusal reason must not claim it is closing anyway');
  assert.match(result.reason, /not confirmed to pass/i);
  assert.match(result.reason, /node_modules/);
});

// BRO-4757 ship-check: two callers spawn `linear-brain.js update --state Done`
// under a hard spawn timeout. The gate's worst case (every attempt running to
// its timeout) plus checkout headroom must stay under the smallest of them, or
// the caller SIGTERMs the gate mid-run. Reads the callers' real caps.
test('Done-gate worst case stays under the callers\' spawn timeouts', () => {
  const caps = [];
  const close = fs.readFileSync(path.join(REPO, 'scripts/close-stuck-verified-cards.js'), 'utf8');
  const m = close.match(/const CLOSE_TIMEOUT_MS = (\d+) \* 60 \* 1000;/);
  assert.ok(m, 'close-stuck-verified-cards.js CLOSE_TIMEOUT_MS not found');
  caps.push(Number(m[1]) * 60000);
  const zombie = fs.readFileSync(path.join(REPO, 'scripts/lib/linear-started-zombie-sweep-verify.js'), 'utf8');
  for (const z of zombie.matchAll(/timeout: (\d+),/g)) caps.push(Number(z[1]));
  assert.ok(caps.length >= 2, 'expected both callers\' caps');
  const CHECKOUT_HEADROOM_MS = 60000;
  const worst = DEFAULT_TIMEOUT_MS * VERIFY_ATTEMPTS + CHECKOUT_HEADROOM_MS;
  assert.ok(worst < Math.min(...caps), `worst case ${worst}ms >= caller cap ${Math.min(...caps)}ms`);
});

// BRO-5837: a checkout timeout is infrastructure, not a verdict on the command.
test('isCheckoutTimeout: spawnSync ETIMEDOUT and signal kills count, ordinary errors do not', () => {
  const { isCheckoutTimeout } = require('./linear-cmd-execution.js');
  assert.equal(isCheckoutTimeout(new Error('spawnSync git ETIMEDOUT')), true);
  assert.equal(isCheckoutTimeout(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })), true);
  assert.equal(isCheckoutTimeout(Object.assign(new Error('x'), { signal: 'SIGTERM', status: null })), true);
  assert.equal(isCheckoutTimeout(new Error('fatal: not a git repository')), false);
  assert.equal(isCheckoutTimeout(null), false);
});

test('makeVerifyCmdEvidence: checkout timeout yields verify-cmd-infra-timeout, still not allowed', () => {
  const core = require('./acceptance-check-core.js');
  const orig = core.makeFreshCheckout;
  core.makeFreshCheckout = () => { throw new Error('spawnSync git ETIMEDOUT'); };
  try {
    delete require.cache[require.resolve('./linear-cmd-execution.js')];
    const { makeVerifyCmdEvidence } = require('./linear-cmd-execution.js');
    const r = makeVerifyCmdEvidence({ repo: REPO })('node --test x.mjs');
    assert.equal(r.allowed, false);
    assert.equal(r.verdict, 'verify-cmd-infra-timeout');
    assert.match(r.reason, /PR-EVIDENCE/);
  } finally {
    core.makeFreshCheckout = orig;
    delete require.cache[require.resolve('./linear-cmd-execution.js')];
  }
});

// BRO-7632: environment-refusal hint + placeholder VERIFY rejection.
import { createRequire as __cr7632 } from 'node:module';
import __assert7632 from 'node:assert/strict';
import { test as __test7632 } from 'node:test';
const __r7632 = __cr7632(import.meta.url)('./linear-cmd-execution.js');

__test7632('BRO-7632: unverifiable timeout gets the re-run hint', () => {
  const h = __r7632.envRefusalHint({ status: 'unverifiable', detail: 'check killed by SIGTERM after 180000ms (timeout — no verdict)' }, { notOnMain: false });
  __assert7632.match(h, /re-run the Done update/);
  __assert7632.doesNotMatch(h, /PR-EVIDENCE/);
});
__test7632('BRO-7632: env cause hint names the cause and the PR-EVIDENCE route', () => {
  const h = __r7632.envRefusalHint({ status: 'unverifiable', detail: 'could not run here', envCause: 'private-texts-absent' }, {});
  __assert7632.match(h, /private-texts-absent/);
  __assert7632.match(h, /PR-EVIDENCE/);
});
__test7632('BRO-7632: missingPath and notOnMain never get an environment hint (BRO-3471 hole)', () => {
  __assert7632.equal(__r7632.envRefusalHint({ status: 'unverifiable', detail: 'names a path absent', missingPath: true }, {}), '');
  __assert7632.equal(__r7632.envRefusalHint({ status: 'unverifiable', detail: 'x' }, { notOnMain: true }), '');
});
__test7632('BRO-7632: a genuine fail mentioning data/ gets no hint', () => {
  __assert7632.equal(__r7632.envRefusalHint({ status: 'fail', detail: 'ENOENT data/shows.json assertion failed' }, {}), '');
});
__test7632('BRO-7632: all-skipped and malformed commands point at the VERIFY line, not the environment', () => {
  const a = __r7632.envRefusalHint({ status: 'unverifiable', detail: 'ran no passing tests (all skipped or none ran)' }, {});
  __assert7632.match(a, /VERIFY line/);
  __assert7632.doesNotMatch(a, /environment problem/);
  __assert7632.match(__r7632.envRefusalHint({ status: 'unverifiable', detail: 'command failed safe-form re-validation at run time: x' }, {}), /VERIFY line/);
});
__test7632('BRO-7632: placeholder VERIFY lines are found, real ones are not', () => {
  for (const bad of ['VERIFY: node --test scripts/BRO-N.test.mjs', 'VERIFY: node scripts/x.js --id <id>', 'VERIFY: node --test XXX', 'VERIFY: TBD'])
    __assert7632.ok(__r7632.findPlaceholderVerify(`text\n${bad}`), bad);
  __assert7632.equal(__r7632.findPlaceholderVerify('VERIFY: node --test scripts/lib/linear-done-gate.test.mjs'), null);
  __assert7632.equal(__r7632.findPlaceholderVerify('no verify line here, mentions BRO-N'), null);
});
__test7632('BRO-7632: bullet, bold and lowercase VERIFY forms are checked too; stderr saying timeout is not a timeout', () => {
  for (const f of ['- VERIFY: node --test BRO-N', '**VERIFY**: node x.js <id>', 'verify: TBD'])
    __assert7632.ok(__r7632.findPlaceholderVerify(f), f);
  const h = __r7632.envRefusalHint({ status: 'unverifiable', detail: 'check exited 3 (cannot verify): upstream timeout error' }, {});
  __assert7632.match(h, /environment problem/);
});

// BRO-9059: an app card's check runs in the app clone only on an explicit hint.
test('BRO-9059: chooseVerifyRepo picks the app clone only on an explicit hint with the clone present', () => {
  const { chooseVerifyRepo } = require(path.join(REPO, 'scripts/lib/linear-cmd-execution.js'));
  const w = '/web', a = '/app';
  assert.equal(chooseVerifyRepo({ hint: 'app', webRepo: w, appRepo: a, appRepoPresent: true }), a);
  assert.equal(chooseVerifyRepo({ hint: 'app', webRepo: w, appRepo: a, appRepoPresent: false }), w); // cloud: no app clone
  assert.equal(chooseVerifyRepo({ hint: null, webRepo: w, appRepo: a, appRepoPresent: true }), w);   // never inferred
  assert.equal(chooseVerifyRepo({ hint: 'app', webRepo: w, appRepo: null, appRepoPresent: true }), w);
});

test('BRO-9059: makeVerifyCmdEvidence runs an app-hinted check in the app repo, an unhinted one in the web repo', (t) => {
  const web = makeRepo();
  const app = makeRepo();
  t.after(() => { for (const r of [web, app]) fs.rmSync(r.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  fs.writeFileSync(path.join(web.work, 'a.txt'), 'a\n');
  web.git('add', '-A'); web.git('commit', '-q', '-m', 'base'); web.git('push', '-q', 'origin', 'main');
  fs.mkdirSync(path.join(app.work, 'tests', 'unit'), { recursive: true });
  fs.writeFileSync(path.join(app.work, 'tests', 'unit', 'app-only.test.mjs'), "import { test } from 'node:test';\ntest('ok', () => {});\n");
  app.git('add', '-A'); app.git('commit', '-q', '-m', 'app'); app.git('push', '-q', 'origin', 'main');

  const verify = makeVerifyCmdEvidence({ repo: web.work, appRepo: app.work, log: () => {} });
  const routed = verify('node --test tests/unit/app-only.test.mjs', { repo: 'app' });
  if (skipForStorageDeferral(t, routed)) return;
  assert.equal(routed.allowed, true, routed.reason);
  const unrouted = verify('node --test tests/unit/app-only.test.mjs');
  if (skipForStorageDeferral(t, unrouted)) return;
  assert.equal(unrouted.allowed, false);
  // no app clone here (cloud): refused as environment, never run against web
  const noClone = makeVerifyCmdEvidence({ repo: web.work, appRepo: path.join(web.root, 'absent'), log: () => {} })('node --test tests/unit/app-only.test.mjs', { repo: 'app' });
  assert.equal(noClone.allowed, false);
  assert.equal(noClone.verdict, 'verify-cmd-app-clone-missing');
});

// BRO-8124 class guard: this file leaked 3 linear-done-verify-* checkouts per
// run (109 found in /tmp on 2026-11-23). Runs last: any checkout this process
// still owns after the tests above finished is a leak.
test('BRO-8124: no linear-done-verify checkout owned by this process survives the tests', () => {
  const leaked = [];
  for (const root of new Set([os.tmpdir(), '/tmp'])) {
    let names = [];
    try { names = fs.readdirSync(root).filter((n) => n.startsWith('linear-done-verify-')); } catch { continue; }
    for (const n of names) {
      try {
        const owner = JSON.parse(fs.readFileSync(path.join(root, n, '.acceptance-owner.json'), 'utf8'));
        if (owner.pid === process.pid) leaked.push(path.join(root, n));
      } catch { /* not ours */ }
    }
  }
  assert.deepEqual(leaked, []);
});

