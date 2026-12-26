// RULE21 / BRO-9610: related coverage must stay bounded, and an unfinished run
// must never disappear or count as a clean verdict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const C = require('../../scripts/lib/land-local-check.js');
const F = require('../../scripts/lib/land-fast-tests.js');
const L = require('../../scripts/lib/land-local-check-log.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const root = fileURLToPath(new URL('../../', import.meta.url));

test('default scopes every unit lane, keeps invariants and related tests on real repo inputs', (t) => {
  assert.equal(C.parseArgs([]).full, false);
  assert.equal(C.parseArgs(['--all']).full, true);
  const universe = F.universeFor(root);
  const cases = [[], ['scripts/lib/land-local-check.js'], ['src/app/browse/page.tsx']];
  for (const changed of cases) {
    const dir = makeTmpDir(t, 'llc-duration-');
    const selection = F.selectFastTests({ changed, universe, readText: f => fs.readFileSync(path.join(root, f), 'utf8') });
    const result = C.prepareLocalScope(root, 'base', 'tip', dir, { select: () => selection });
    assert.equal(result.count, selection.files.length);
    assert.ok(result.count > 0 && result.count < universe.nodeSet.size / 2);
    for (const gate of F.FAST_GATES) {
      const actual = fs.readFileSync(path.join(dir, `${gate}.files`), 'utf8').trim().split('\n').filter(Boolean);
      assert.deepEqual(actual, selection.files.filter(f => f.gate === gate).map(f => f.file));
    }
    assert.ok(selection.files.some(f => f.why === 'invariant'));
    if (changed.length) assert.ok(selection.files.some(f => f.why !== 'invariant'));
    assert.equal(fs.existsSync(path.join(dir, 'lint-workflows.files')), false, 'repo-wide gates stay full');
  }
});

test('local e2e scope selects related manifest tests and writes an empty scope', (t) => {
  for (const changed of [[], ['tests/unit/data-core.test.ts'], ['scripts/lib/land-local-check.js']]) {
    const dir = makeTmpDir(t, 'llc-e2e-');
    const universe = F.universeFor(root, { includeE2e: true });
    const selection = F.selectFastTests({ changed, universe, readText: f => fs.readFileSync(path.join(root, f), 'utf8') });
    C.prepareLocalScope(root, 'base', 'tip', dir, { select: () => selection });
    const files = fs.readFileSync(path.join(dir, 'unit-tests-e2e.files'), 'utf8').trim().split('\n').filter(Boolean);
    if (!changed.length) assert.deepEqual(files, []);
    if (changed.includes('tests/unit/data-core.test.ts')) assert.ok(files.includes('tests/unit/data-core.test.ts'));
    assert.ok(files.length < universe.e2eSet.size);
  }
});

test('full is explicit; failed selection never falls back to the whole suite', (t) => {
  const dir = path.join(makeTmpDir(t, 'llc-scope-'), 'scope');
  assert.deepEqual(C.prepareLocalScope(root, 'base', 'tip', dir, { full: true, select: () => assert.fail('full does not select') }), { dir: '', count: null });
  assert.equal(fs.existsSync(dir), false);
  for (const selection of [null, { files: [] }]) {
    assert.throws(() => C.prepareLocalScope(root, 'base', 'tip', dir, { select: () => selection }), /could not select/);
  }
});

test('CLI supervisor preserves success/failure and stops a hung process group before the harness', async (t) => {
  assert.ok(C.LOCAL_BUDGET_MS <= 25 * 60_000 && C.LOCAL_BUDGET_MS > 0);
  for (const code of [0, 1, 3]) {
    assert.equal(await C.runWithinBudget(process.execPath, ['-e', `process.exitCode = ${code}`], { budgetMs: 10000, stdio: 'ignore' }), code);
  }
  const dir = makeTmpDir(t, 'llc-deadline-');
  const heartbeat = path.join(dir, 'heartbeat');
  const descendant = `process.on('SIGTERM', () => {}); setInterval(() => require('fs').appendFileSync(${JSON.stringify(heartbeat)}, '.'), 20);`;
  const leader = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {stdio: 'ignore'}); setInterval(() => {}, 1000);`;
  const before = Date.now();
  assert.equal(await C.runWithinBudget(process.execPath, ['-e', leader], { budgetMs: 1500, graceMs: 100, stdio: 'ignore' }), 124);
  assert.ok(Date.now() - before < 10000);
  assert.ok(fs.statSync(heartbeat).size > 0, 'descendant ran before the deadline');
  const size = fs.statSync(heartbeat).size;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(fs.statSync(heartbeat).size, size, 'TERM-resistant descendant was killed too');
});

test('recorded starts survive a killed supervisor; elapsed time and completed verdicts are retained', (t) => {
  const file = path.join(makeTmpDir(t, 'llc-log-'), 'checks.jsonl');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const started = new Date(Date.now() - 26 * 60_000);
  L.recordStart(root, { file, head, now: started, budgetMs: C.LOCAL_BUDGET_MS });
  let rec = L.latestVerdict({ sha: head, file });
  assert.equal(rec.verdict, 'timed-out');
  assert.ok(rec.durationMs >= 26 * 60_000);
  L.recordVerdict(root, 124, { file, head, durationMs: 1500100, mode: 'related' });
  rec = L.latestVerdict({ sha: head, file });
  assert.equal(rec.verdict, 'timed-out');
  assert.equal(rec.durationMs, 1500100);
  assert.equal(rec.mode, 'related');
  L.recordVerdict(root, 0, { file, head, durationMs: 60000 });
  assert.equal(L.latestVerdict({ sha: head, file }).verdict, 'clean');
  const entry = { verdict: 'running', ts: started.toISOString(), pid: 123, budgetMs: C.LOCAL_BUDGET_MS };
  const within = started.getTime() + 1000;
  assert.equal(L.resolveRunning(entry, within, () => false).verdict, 'interrupted');
  assert.equal(L.resolveRunning(entry, within + 86400000, () => false).durationMs, undefined,
    'a dead process has no known runtime, even if the next push is a day later');
  assert.equal(L.resolveRunning(entry, within, () => true).verdict, 'running');
});

test('both preflight callers report incomplete runs without recommending the same check again', async () => {
  const { localCheckWarning } = await import('../../scripts/lib/land-preflight.mjs');
  const { landCheckGate } = require('../../scripts/lib/visual-approval.js');
  for (const verdict of ['timed-out', 'interrupted', 'running']) {
    const result = localCheckWarning({ root, src: 'HEAD', seams: { changedFiles: ['scripts/lib/land-local-check.js'], latestVerdict: () => ({ verdict, durationMs: 1500100 }) } });
    assert.equal(result.status, verdict);
    assert.match(result.warning, /25\.0 min/);
    assert.doesNotMatch(result.warning, /run `node/);
    const held = landCheckGate({ status: verdict, env: { VISUAL_APPROVAL_LAND_CHECK: 'strict' } });
    assert.equal(held.action, 'refuse', 'incomplete cannot bypass a strict gate');
    assert.doesNotMatch(held.message, /Run `node/);
  }
});
