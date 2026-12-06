// BRO-8798: "already fixed on main" closes only on the card's own VERIFY, never on Codex's word, and a disproved
// claim is Codex's miss (a short plain ban), not a 60-day structural hold. Pure functions from the real module (§15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const r = require('../../scripts/lib/codex-runner.js');

const DAY = 24 * 3600_000;
const now = Date.parse('2026-12-05T12:00:00Z');
const at = (d) => new Date(now - d * DAY).toISOString();
const ALREADY = 'BRO-4289 is already fixed on main, no files changed.';
const note = (cls, d) => ({ createdAt: at(d), body: r.bounceTodoNote({ bounceClass: cls, why: '1 Codex attempt(s) did not pass the checks.', summary: ALREADY }) });

test('a refused "already fixed" close records genuine-failure, not the structural already-fixed class', () => {
  assert.equal(r.bounceClassFor({ refusedClose: true, report: ALREADY }), 'genuine-failure');
  assert.equal(r.STRUCTURAL_BOUNCE_CLASSES.has(r.bounceClassFor({ refusedClose: true, report: ALREADY })), false);
});

test('without a refusal the class is classifyBounce unchanged', () => {
  assert.equal(r.bounceClassFor({ report: ALREADY }), 'already-fixed');
  assert.equal(r.bounceClassFor({ report: ALREADY }), r.classifyBounce({ report: ALREADY }));
  assert.equal(r.bounceClassFor(), 'genuine-failure');
});

test('a refusal never hides a real blocker class (Mac, owner, credential)', () => {
  const mac = { refusedClose: true, remaining: ["On the owner's Mac, run the check."], report: ALREADY };
  assert.equal(r.bounceClassFor(mac), 'mac-or-private');
  assert.equal(r.bounceClassFor({ refusedClose: true, report: 'Already fixed. `GA4_PROPERTY_ID` is unset, so the audit is blocked by missing credentials.' }), 'missing-credential');
});

test('the card returns to Codex after the short plain ban, where the old class held it 60 days', () => {
  const refusedCls = r.bounceClassFor({ refusedClose: true, report: ALREADY });
  assert.equal(r.codexBouncedRecently([note(refusedCls, 6)], now), false, 'untouched 6 days after a refused close: back to Codex');
  assert.equal(r.codexBouncedRecently([note('already-fixed', 6)], now), true, 'the old structural class still held it');
  assert.equal(r.codexBouncedRecently([note(refusedCls, 2)], now), true, 'fresh bounce: the Claude worker gets first go');
});

test('unclaimed window is 5 days (BRO-8798 measured handoff p90 3.1 days)', () => {
  assert.equal(r.UNCLAIMED_RETRY_MS, 5 * DAY);
  const plain = (d) => note('genuine-failure', d);
  assert.equal(r.codexBouncedRecently([plain(4)], now), true);
  assert.equal(r.codexBouncedRecently([plain(5.5)], now), false);
  assert.equal(r.codexBouncedRecently([plain(6), { createdAt: at(5), body: 'Claimed by https://claude.ai/code/session_x' }], now), true, 'a claimed card keeps the 14-day memory');
});

test('a narrative launchd log mention no longer marks a card Mac-only; real launchd work still does', () => {
  const fit = (title, description) => r.codexCardFit({ title, description, verify: 'node --test tests/unit/x.test.mjs' });
  const canaryText = 'The pipeline starved with no trace but a /tmp launchd log; this canary catches it.';
  assert.equal(fit('Fix the probe', canaryText).skip, null, 'the narrative mention alone is not Mac work');
  assert.equal(fit('CANARY: touch data/audit/canary-2026-11-28.marker', canaryText).skip, 'pipeline-probe', 'canaries stay off Codex by name, not by accident');
  assert.equal(fit('opening-night monitor harness: launchd env lacks .env keys', '').skip, 'mac-only');
  assert.equal(fit('Fix the thing', 'Reload the launchd job after the edit.').skip, 'mac-only');
  assert.equal(fit('Fix the thing', 'Check launchd logs on the Mac').skip, 'mac-only', 'on the Mac still counts');
});

// BRO-8798 incident: `daily-runner.js --help` took the run lock and restored the Codex login before printing
// anything. --help must print usage and exit with no side effect, and must not exit an importer (BRO-5321).
test('daily-runner --help prints usage and exits fast; importing it with --help does not exit', async () => {
  const { spawnSync } = await import('node:child_process');
  const env = { ...process.env, GITHUB_ACTIONS: '', CODEX_CAN_DISPATCH: '' };
  const t0 = Date.now();
  const run = spawnSync(process.execPath, ['scripts/codex/daily-runner.js', '--help'], { encoding: 'utf8', timeout: 15000, env });
  assert.equal(run.status, 0, `exit ${run.status} signal ${run.signal} ${run.stderr}`);
  assert.match(run.stdout, /^daily-runner\.js /, 'the first thing printed is the usage block');
  assert.equal(run.stderr, '', 'nothing logged (the live run logs before it locks)');
  assert.ok(Date.now() - t0 < 10000, 'no install or network round trip');
  const imp = spawnSync(process.execPath, ['-e', "require('./scripts/codex/daily-runner.js'); console.log('still-here')", '--', '--help'], { encoding: 'utf8', timeout: 15000, env });
  assert.match(imp.stdout, /still-here/, `importer exited: ${imp.stderr}`);
});

// Review findings (ship-check): a check that never ran disproves nothing; CODEX-OK cannot hand Codex a canary;
// reading launchd logs is still Mac work.
test('an infra-timeout refusal keeps the already-fixed reading; a real failed check downgrades it', () => {
  const timeout = '❌ REFUSED (verify-cmd-infra-timeout) — BRO-1 not moved to Done';
  assert.equal(r.bounceClassFor({ refusedClose: true, refusalOut: timeout, report: ALREADY }), 'already-fixed');
  assert.equal(r.bounceClassFor({ refusedClose: true, refusalOut: '❌ REFUSED (verify-cmd-failed) — BRO-1', report: ALREADY }), 'genuine-failure');
});
test('a canary stays off Codex even with CODEX-OK, and reading launchd logs stays mac-only', () => {
  const fit = (title, description, comments = []) => r.codexCardFit({ title, description, verify: 'node --test tests/unit/x.test.mjs', comments, nowMs: now, canDispatch: false });
  assert.equal(fit('CANARY: touch data/audit/canary-2026-11-28.marker', 'probe', [{ body: 'CODEX-OK', createdAt: at(1) }]).skip, 'pipeline-probe');
  assert.equal(fit('Fix the failing job', 'Inspect launchd logs and fix the failing job.').skip, 'mac-only');
  assert.equal(fit('Fix the failing job', 'Tail the launchd log for the poller.').skip, 'mac-only');
});
