import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkPendingPlans } from '../../scripts/lib/land-preflight.mjs';
import { copyPendingPlanChecks } from '../helpers/pending-plan-checks.mjs';

test('pending plans use the proposed tree checker and its allowlist, including the rebased tree', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-allowlist-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const materialized = [];
  const makeTemp = fs.mkdtempSync.bind(fs);
  t.mock.method(fs, 'mkdtempSync', (...args) => {
    const dir = makeTemp(...args);
    if (path.basename(dir).startsWith('land-preflight-tree-')) materialized.push(dir);
    return dir;
  });
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: {
    ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@invalid',
  } }).trim();
  const commit = name => { git('add', '.'); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  git('config', 'gc.auto', '0');
  git('config', 'maintenance.auto', 'false');
  copyPendingPlanChecks(root);
  const allowlist = path.join(root, 'scripts/lib/run-script-allowlist.js');
  const original = fs.readFileSync(allowlist, 'utf8');
  const script = 'fixture-branch-only.js';
  const added = original.replace('const ALLOWED_SCRIPTS = [', `const ALLOWED_SCRIPTS = [\n  '${script}',`);
  assert.notEqual(added, original);
  const base = commit('base');
  const planPath = 'data/pending-fixes/bro-10044.json';
  const writePlan = script => {
    fs.mkdirSync(path.dirname(path.join(root, planPath)), { recursive: true });
    fs.writeFileSync(path.join(root, planPath), JSON.stringify({
      issueNumber: 'bro-10044', planId: 'fixture', status: 'pending',
      plan: { actions: [{ type: 'run-script', script }] },
    }));
  };
  const check = (tip, extra = {}) => {
    const verdict = checkPendingPlans({ cwd: root, base, tip, ...extra });
    assert.ok(materialized.every(dir => !fs.existsSync(dir)), 'each judged tree is removed, including after errors');
    return verdict;
  };
  fs.writeFileSync(allowlist, added);
  writePlan(script);
  const allowed = commit('allow script and add plan');
  assert.equal(check(allowed).status, 'pass', 'a branch-only script must not be refused by the hook checkout');

  writePlan('fixture-unknown.js');
  const unknown = commit('unknown script');
  assert.match(check(unknown).problems.join('\n'), /not in allowlist/);
  assert.equal(check(unknown, { landedTip: allowed }).status, 'pass', 'rebased tree wins over tip');
  assert.equal(check(allowed, { landedTip: unknown }).status, 'fail');

  // A dependency cached from the previous check must not authorize this tree.
  fs.writeFileSync(allowlist, original.replace(/  'rebuild-all-reviews\.js',?\n/, ''));
  writePlan('rebuild-all-reviews.js');
  const removed = commit('remove a script allowed in the hook checkout');
  assert.equal(check(removed).status, 'fail');

  fs.unlinkSync(path.join(root, 'scripts/lib/pending-fix-plan-checks.js'));
  const missing = commit('checker unavailable');
  assert.equal(check(missing).status, 'skip', 'unavailable evidence is never a pass');
});
