// BRO-9007: a manual automation freeze must always be released at expiry, and a bare manual freeze must be refused.
// 2026-12-08: a manual freeze of 133 workflows (Codex lane included) stayed on 2h past expiry because nothing but a
// throttled cron released it. Release now rides vercel-deploy.yml's preflight (scripts/freeze-expiry-kick.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const f = require('../../scripts/lib/automation-freeze.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '../..');

const M = 60000;
const files = Array.from({ length: 133 }, (_, i) => `wf-${i}.yml`);
const frozenAt = Date.parse('2026-12-08T14:06:13Z');
const expiresAt = Date.parse('2026-12-08T14:22:13Z');
const manualLedger = () => ({ status: 'frozen', source: 'manual', frozenAt: new Date(frozenAt).toISOString(), expiresAt: new Date(expiresAt).toISOString(), disabled: files.slice(), pending: [], failed: [] });

test('an expired 133-workflow manual freeze is kicked by the release path, and released by the dispatch it makes', () => {
  const ledger = manualLedger();
  // 2h past expiry with only the original freeze run in history: the exact 2026-12-08 state.
  const runs = [{ status: 'completed', created_at: new Date(frozenAt).toISOString() }];
  const kick = f.planExpiryKick({ ledger, nowMs: expiresAt + 120 * M, runs });
  assert.equal(kick.kick, true);
  assert.equal(kick.reason, 'expired-unreleased');
  // the kick dispatches action=clock; with no press night active the clock answers unfreeze, which re-enables everything.
  const clock = f.planClockFreeze({ shows: [], ledger, nowMs: expiresAt + 20 * M });
  assert.equal(clock.action, 'unfreeze');
  const plan = f.planUnfreeze(ledger, { now: expiresAt + 20 * M, auto: false });
  assert.equal(plan.enable.length, 133);
  // and it never kicks before expiry (+grace)
  assert.equal(f.planExpiryKick({ ledger, nowMs: expiresAt + 1 * M, runs }).kick, false);
});

test('the release path is wired: vercel-deploy.yml runs freeze-expiry-kick.js and is itself never frozen', () => {
  const text = fs.readFileSync(path.join(root, '.github/workflows/vercel-deploy.yml'), 'utf8');
  const m = text.match(/- name: Expired-freeze release kick\n((?:        .*\n|\n)+)/);
  assert.ok(m, 'vercel-deploy.yml lost the "Expired-freeze release kick" step: nothing releases an expired manual freeze');
  const step = m[1];
  assert.match(step, /run: timeout \d+ node scripts\/freeze-expiry-kick\.js/);
  assert.match(step, /continue-on-error: true/, 'the kick must never block a deploy');
  assert.match(step, /if: inputs\.wait_for_run == ''/, 'the only allowed skip is a pre-warm run');
  assert.ok(f.NEVER_FREEZE.has('vercel-deploy.yml'), 'vercel-deploy.yml must be unfreezable or the kick dies with the freeze');
  const targets = f.planFreeze([{ file: 'vercel-deploy.yml', triggers: { schedule: true, workflowRun: [], dispatch: true } }], new Set(), null, { pressNight: false, westEndActive: false }).targets;
  assert.deepEqual(targets, []);
});

test('manual freeze with neither --only nor --all is refused (exit 2) before any ledger write; --only and --all pass', (t) => {
  const { spawnSync } = require('node:child_process');
  const dir = makeTmpDir(t, 'freeze-all-guard-');
  const ledger = path.join(dir, 'ledger.json');
  const run = (...a) => spawnSync('node', ['scripts/automation-freeze.js', 'freeze', '--dry-run', `--ledger=${ledger}`, ...a], { encoding: 'utf8', cwd: root });
  const bare = run('--hours=1');
  assert.equal(bare.status, 2, bare.stdout + bare.stderr);
  assert.match(bare.stderr, /manual freeze refused/);
  assert.equal(run('--hours=1', '--only=').status, 2);
  assert.equal(fs.existsSync(ledger), false);
  assert.equal(run('--hours=1', '--only=audit-time-bomb-tests.yml').status, 0);
  const all = run('--hours=1', '--all');
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /workflows to disable/);
});

test('the workflow passes --all only from the all input, and the clock path needs no flag', (t) => {
  const text = fs.readFileSync(path.join(root, '.github/workflows/automation-freeze.yml'), 'utf8');
  assert.match(text, /ALL: \$\{\{ github\.event\.inputs\.all == 'true' && '--all' \|\| '' \}\}/);
  assert.match(text, /--only="\$ONLY" \$ALL \$DRY/);
  const dir = makeTmpDir(t, 'freeze-clock-');
  fs.writeFileSync(path.join(dir, 'shows.json'), '[]');
  const r = require('node:child_process').spawnSync('node', ['scripts/automation-freeze.js', 'clock', '--dry-run', `--ledger=${path.join(dir, 'l.json')}`, `--shows=${path.join(dir, 'shows.json')}`], { encoding: 'utf8', cwd: root });
  assert.notEqual(r.status, 2, r.stderr);
});
