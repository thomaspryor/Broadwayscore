// land.yml main-red lanes (BRO-5079/5194) and BRO-5196 queue parking.
// BRO-5196: the Land job's first step ("Admit to the landing queue") parks a
// run behind a deep landing queue by cancelling it, so no runner sleep-polls.
// The parking tests execute the REAL `run:` block from land.yml with stubbed git/gh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { isMainRedBranch } = require('./land-main-red.js');
const { decideSweep } = require('./land-queue-backoff.js');

const NOW = Date.parse('2026-10-11T22:00:00Z');
const min = (m) => new Date(NOW - m * 60000).toISOString();
const run = (id, branch, o = {}) => ({ id, head_branch: branch, head_sha: `sha${id}`, status: 'completed', conclusion: 'success', run_attempt: 1, created_at: min(30), updated_at: min(30), path: '.github/workflows/land.yml', ...o });
const MR = 'land/main-red-bro-5079-test-fix';

test('isMainRedBranch only matches land/** branches naming main-red', () => {
  assert.equal(isMainRedBranch(MR), true);
  assert.equal(isMainRedBranch('land/bro-5079-fix'), false);
  assert.equal(isMainRedBranch('main-red'), false);
});

// Replay of 2026-10-11: BRO-5079's main-red lane was stranded behind ordinary
// lanes; the sweep must re-run it first.
test('replay 2026-10-11: sweep prefers the stranded main-red lane', () => {
  const stranded = run(38171633112, MR, { conclusion: 'cancelled', updated_at: min(40), created_at: min(100) });
  const ordinary = run(555, 'land/bro-5000-old', { conclusion: 'cancelled', updated_at: min(90), created_at: min(200) });
  const refs = new Map([[MR, stranded.head_sha], ['land/bro-5000-old', ordinary.head_sha]]);
  const d = decideSweep({ cancelledRuns: [ordinary, stranded], refs, now: NOW });
  assert.equal(d.action, 'inspect');
  assert.equal(d.candidates[0].id, stranded.id, 'main-red lane is re-run before an older ordinary lane');
});

// BRO-5194: an in-runner sleep-poll job between Checks and Land held ~6 runners
// and starved test.yml on main. Main-red priority lives in the mutex ticket.
test('workflow wiring: no sleep-poll admit job; Land needs checks (+dispatch-guard), never checks-shard; main-red tickets sort first', () => {
  const y = readFileSync(new URL('../../.github/workflows/land.yml', import.meta.url), 'utf8');
  assert.ok(!/\n  admit:/.test(y), 'no admit job (BRO-5194)');
  assert.ok(!/land-admit/.test(y));
  // BRO-7324: Land also reads dispatch-guard's shard flag; never checks-shard.
  assert.match(y, /\n  land:\n    name: Land\n(?:    #[^\n]*\n)*    needs: \[dispatch-guard, checks, e2e-local, ugc-local\]\n    if: \$\{\{ !cancelled\(\) && needs\.checks\.result == 'success' && \(needs\.dispatch-guard\.outputs\.shard != 'true' \|\| needs\.checks\.outputs\.node_shard != '' \|\| needs\.checks\.outputs\.skip_gauntlet == 'true'\) \}\}/);
  const landJob = y.slice(y.indexOf('\n  land:\n'), y.indexOf('\n  alert-red:\n'));
  assert.ok(!/needs:[^\n]*checks-shard/.test(landJob), 'Land never needs checks-shard (A merges or runs part 2)');
  // Runner B is advisory: its red/cancel must never make the run conclusion red.
  const shardJob = y.slice(y.indexOf('\n  checks-shard:\n'));
  const shardHeader = shardJob.slice(0, shardJob.indexOf('\n    steps:\n'));
  assert.match(shardHeader, /\n    continue-on-error: true(?:\n|$)/, 'checks-shard has job-level continue-on-error: true');
  // BRO-7324: both runners check out ONE core-data rev (dispatch-guard's pin);
  // Land and e2e-local never pin (they read live main's data).
  assert.match(y, /\n      data_rev: \$\{\{ steps\.shard\.outputs\.data_rev \}\}\n/, 'dispatch-guard exposes data_rev');
  const coreDataRefs = (job) => [...job.matchAll(/uses: \.\/\.github\/actions\/checkout-core-data\n        with:\n(?:          [^\n]*\n)*/g)]
    .map((m) => (m[0].match(/\n          ref: ([^\n]*)/) || [])[1] || null);
  const checksJob = y.slice(y.indexOf('\n  checks:\n'), y.indexOf('\n  e2e-local:\n'));
  assert.match(checksJob.slice(0, checksJob.indexOf('\n    steps:\n')), /\n    needs: dispatch-guard\n/);
  assert.deepEqual(coreDataRefs(checksJob), ["${{ needs.dispatch-guard.outputs.shard == 'true' && github.run_attempt == '1' && needs.dispatch-guard.outputs.data_rev || '' }}"]);
  assert.deepEqual(coreDataRefs(shardJob), ["${{ needs.dispatch-guard.outputs.shard == 'true' && github.run_attempt == '1' && needs.dispatch-guard.outputs.data_rev || '' }}"]);
  assert.deepEqual(coreDataRefs(landJob), [null], 'Land checks out live core-data main');
  assert.deepEqual(coreDataRefs(y.slice(y.indexOf('\n  e2e-local:\n'), y.indexOf('\n  land:\n'))), [null], 'e2e-local checks out live core-data main');
  const { ticketName } = require('./land-mutex.js');
  const t = (mainRed) => ticketName({ mainRed, enqueuedAt: 1, runId: '1', attempt: 1 });
  assert.ok(t(true) < t(false), 'main-red ticket sorts ahead of an ordinary one');
});

const m = require('./land-mutex.js');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const yml = readFileSync(path.join(ROOT, '.github/workflows/land.yml'), 'utf8');

/** The `run: |` body of the named step in the land job. */
function runBlock(stepName) {
  const lines = yml.slice(yml.indexOf('\n  land:\n')).split('\n');
  const i = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  assert.ok(i >= 0, `step ${stepName} exists in the land job`);
  const r = lines.findIndex((l, k) => k > i && /^ {8}run: \|$/.test(l));
  const out = [];
  for (let k = r + 1; k < lines.length && (lines[k] === '' || /^ {10}/.test(lines[k])); k += 1) out.push(lines[k].slice(10));
  return out.join('\n');
}

function runAdmit({ branch = 'land/bro-1', tickets = 0, staleTickets = 0, lsFails = false, cancelFails = false, env = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'admit-'));
  try {
    const log = path.join(dir, 'calls.log');
    const mk = (n, ageMs, off) => Array.from({ length: n }, (_, i) => `sha${off + i}\trefs/land-mutex/queue/1-${String(Date.now() - ageMs + i).padStart(13, '0')}-${100 + off + i}-1`);
    const ls = [...mk(tickets, 60000, 0), ...mk(staleTickets, 3 * 3600e3, 500)].join('\n');
    const stub = (name, body) => { writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`); chmodSync(path.join(dir, name), 0o755); };
    writeFileSync(path.join(dir, 'ls.txt'), ls ? `${ls}\n` : '');
    stub('git', `echo "git $*" >> "${log}"; ${lsFails ? 'exit 1' : `cat "${dir}/ls.txt"`}`);
    stub('gh', `echo "gh $*" >> "${log}"; ${cancelFails ? 'exit 1' : 'exit 0'}`);
    stub('sleep', `echo "sleep $*" >> "${log}"`);
    writeFileSync(path.join(dir, 'run.sh'), `set -eo pipefail\n${runBlock(m.PARK_STEP_NAME)}\n`);
    const out = execFileSync('bash', [path.join(dir, 'run.sh')], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, BRANCH: branch, GH_TOKEN: 'tok', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '777', ...env },
    });
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
    return { out, cancelled: /gh api -X POST repos\/o\/r\/actions\/runs\/777\/cancel/.test(calls), calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the admit step name in land.yml is the marker land-mutex.js looks for, and it is the first step', () => {
  const land = yml.slice(yml.indexOf('\n  land:\n'));
  assert.equal(land.match(/\n {6}- name: (.+)\n/)[1], m.PARK_STEP_NAME);
});

test('a queue below the park depth proceeds without cancelling', () => {
  assert.equal(runAdmit({ tickets: m.PARK_DEPTH - 1 }).cancelled, false);
});

test('a queue at the park depth cancels the run (parks) and waits to be killed', () => {
  const r = runAdmit({ tickets: m.PARK_DEPTH });
  assert.equal(r.cancelled, true);
  assert.match(r.calls, /sleep 600/);
  assert.equal(runAdmit({ tickets: 14 }).cancelled, true);
});

test('leaked tickets older than the park window do not count toward the depth', () => {
  assert.equal(runAdmit({ tickets: 2, staleTickets: 20 }).cancelled, false);
  assert.equal(runAdmit({ tickets: 4, staleTickets: 20 }).cancelled, true);
});

test('a main-red fix lane never parks, however deep the queue', () => {
  assert.equal(runAdmit({ branch: 'land/main-red-bro-5079', tickets: 14 }).cancelled, false);
  assert.equal(runAdmit({ branch: 'land/BRO-5079-Main-Red', tickets: 14 }).cancelled, false);
});

test('fails open: unreadable queue, refused cancel, kill switches', () => {
  assert.equal(runAdmit({ tickets: 14, lsFails: true }).cancelled, false);
  const refused = runAdmit({ tickets: 14, cancelFails: true });
  assert.match(refused.out, /could not cancel this run/);
  assert.equal(runAdmit({ tickets: 14, env: { LAND_MUTEX_DISABLED: 'true' } }).cancelled, false);
  assert.equal(runAdmit({ tickets: 14, env: { LAND_MUTEX_PARK_DEPTH: '0' } }).cancelled, false);
});

test('LAND_MUTEX_PARK_DEPTH overrides the default depth', () => {
  assert.equal(runAdmit({ tickets: 6, env: { LAND_MUTEX_PARK_DEPTH: '8' } }).cancelled, false);
  assert.equal(runAdmit({ tickets: 8, env: { LAND_MUTEX_PARK_DEPTH: '8' } }).cancelled, true);
});

test('the always() steps are skipped for a parked run, so it leaves no completed work step', () => {
  const land = yml.slice(yml.indexOf('\n  land:\n'), yml.indexOf('\n  alert-red:\n'));
  const always = land.match(/^ {8}if: always\(\).*$/gm) || [];
  assert.ok(always.length >= 2);
  for (const l of always) assert.match(l, /steps\.admit\.outcome == 'success'/);
});

// BRO-7101: the browser E2E land gate. Land needs e2e-local and refuses (when
// LAND_E2E_BROWSER_BLOCKING=1) on any verdict but pass for a site diff; the
// refusal sits before the mutex, alerts through land-alert.js and does not
// also fire the generic notify-failure.
test('workflow wiring: e2e-local verdict gates the land (BRO-7101)', () => {
  const y = readFileSync(new URL('../../.github/workflows/land.yml', import.meta.url), 'utf8');
  const e2e = y.slice(y.indexOf('\n  e2e-local:\n'), y.indexOf('\n  land:\n'));
  for (const o of ['site_diff: ${{ steps.rebase.outputs.site_diff }}', 'verdict: ${{ steps.verdict.outputs.verdict }}', 'new_failures: ${{ steps.verdict.outputs.new_failures }}']) {
    assert.ok(e2e.includes(`\n      ${o}\n`), `e2e-local exposes ${o}`);
  }
  assert.match(e2e, /id: verdict\n[\s\S]*--github-output "\$GITHUB_OUTPUT" \|\| rc=\$\?\n[\s\S]*echo "verdict=\$\(\[ "\$rc" = 0 \] && echo pass \|\| echo fail\)" >> "\$GITHUB_OUTPUT"/);
  // Armed, e2e-local fails like a gate (so "Re-run failed jobs" re-runs it).
  assert.equal((e2e.match(/continue-on-error: \$\{\{ vars\.LAND_E2E_BROWSER_BLOCKING != '1' \}\}/g) || []).length, 2, 'job + verdict step continue-on-error only while unarmed');
  assert.ok(!/continue-on-error: true/.test(e2e.slice(e2e.indexOf('id: verdict'))), 'verdict step is not unconditionally continue-on-error');
  // A branch whose browser run never completed is never a pass.
  assert.match(e2e, /INFRA=\$\(grep -E '\^::error::e2e-local gate failed:[^\n]*\| grep -v ' > '[\s\S]*echo "verdict=fail"/, 'per-test lines (file > title) are not infra');
  // Deploy inputs count as a site diff.
  for (const p of ['content/', 'tailwind\\.config\\.', 'scripts/(prebuild|generate-)']) assert.ok(e2e.includes(p), `site_diff covers ${p}`);
  const landJob = y.slice(y.indexOf('\n  land:\n'), y.indexOf('\n  alert-red:\n'));
  const at = (name) => { const i = landJob.indexOf(`- name: ${name}\n`); assert.ok(i > 0, `land step "${name}" exists`); return i; };
  assert.ok(at('Generate gitignored manifests') < at('Refuse on new E2E failures'), 'gate runs after checkout + manifests (alert needs the tree)');
  assert.ok(at('Refuse on new E2E failures') < at('Wait for the landing mutex'), 'gate runs before the mutex and the train');
  const gate = landJob.slice(at('Refuse on new E2E failures'), at('Wait for the landing mutex'));
  assert.match(gate, /if: vars\.LAND_E2E_BROWSER_BLOCKING == '1'\n/);
  assert.match(gate, /\[ "\$SITE_DIFF" = "false" \][^\n]*exit 0/);
  assert.match(gate, /\[ "\$VERDICT" = "pass" \][^\n]*exit 0/);
  assert.match(gate, /failed_check=e2e-local[\s\S]*exit 1\n/, 'anything else (fail, empty = crashed/cancelled) refuses');
  assert.match(gate, /\[ "\$E2E_RESULT" = "cancelled" \][\s\S]*git ls-remote origin "refs\/heads\/\$BRANCH"[\s\S]*\[ "\$NOW" != "\$TIP" \][\s\S]*exit 0/, 'a run superseded by a newer push is left to --expect-tip, not paged');
  // land-timing-report.js reads the refusal's cause from this shape.
  const { causeFromMessage } = require('./land-timing-report.js');
  const msg = /MSG="([^"]*)"/.exec(gate)[1].replace(/\$BRANCH/g, 'land/x').replace(/\$WHY/g, 'the branch newly breaks 2 browser E2E test(s)');
  assert.equal(causeFromMessage(msg), 'landing refused: e2e-local');
  const alert = landJob.slice(at('Alert — landing refused'), at('Commit alert-router ledger changes'));
  assert.match(alert, /failure\(\) && \(steps\.e2e_gate\.outcome == 'failure' \|\| steps\.bundle_gate\.outcome == 'failure' \|\| steps\.ugc_gate\.outcome == 'failure'\)/);
  assert.match(alert, /steps\.e2e_gate\.outputs\.failed_check/);
  assert.match(alert, /steps\.bundle_gate\.outputs\.failed_check/);
  assert.match(landJob.slice(at('Notify on failure')), /if: failure\(\) && steps\.refused\.outcome != 'failure' && steps\.e2e_gate\.outcome != 'failure' && steps\.bundle_gate\.outcome != 'failure' && steps\.ugc_gate\.outcome != 'failure'\n/);
  // BRO-9137: the bundle-size refusal sits between the E2E gate and the mutex,
  // and land-timing-report.js keys its cause the same way.
  const bundle = landJob.slice(at('Refuse on bundle-size breach (BRO-9137)'), at('Wait for the landing mutex'));
  assert.ok(at('Refuse on new E2E failures') < at('Refuse on bundle-size breach (BRO-9137)'));
  const bmsg = /MSG="([^"]*)"/.exec(bundle)[1].replace(/\$BRANCH/g, 'land/x').replace(/\$\{BUNDLE_REASON[^}]*\}/g, 'over the 340kB cap: /my-shows 345kB');
  assert.equal(causeFromMessage(bmsg), 'landing refused: bundle-size');
});
