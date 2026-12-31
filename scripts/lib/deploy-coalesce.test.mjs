import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { decide } = require('./deploy-coalesce.js');
const { URGENT_SOURCES } = require('./should-deploy-gate.js');

const run = (id, o = {}) => ({ id, status: 'in_progress', head_branch: 'main', display_title: 'Deploy to Vercel', ...o });
const jobs = (coreStatus, { deployStatus = 'in_progress', gate = 'success' } = {}) => [
  { name: 'should-deploy', status: 'completed', conclusion: gate },
  { name: 'deploy', status: deployStatus, steps: [{ name: 'Deploy to Production', status: coreStatus }] },
];

test('cancels older run still before Deploy to Production', () => {
  assert.deepEqual(decide({ selfRunId: 20, runs: [run(10)], jobsByRun: { 10: jobs('pending') } }).cancel, [10]);
});
test('cancels older run whose deploy job is still queued', () => {
  assert.deepEqual(decide({ selfRunId: 20, runs: [run(10)], jobsByRun: { 10: jobs('pending', { deployStatus: 'queued' }) } }).cancel, [10]);
});
test('keeps older run that already started/finished core data checkout', () => {
  for (const s of ['in_progress', 'completed']) assert.deepEqual(decide({ selfRunId: 20, runs: [run(10)], jobsByRun: { 10: jobs(s) } }).cancel, []);
});
test('never cancels newer or same-id runs (oldest is never superseded by older)', () => {
  assert.deepEqual(decide({ selfRunId: 10, runs: [run(10), run(20)], jobsByRun: { 10: jobs('pending'), 20: jobs('pending') } }).cancel, []);
});
test('keeps pre-warm, completed, gate-not-success, and unknown-shape runs', () => {
  const runs = [run(1, { display_title: 'Deploy to Vercel (pre-warm for run 5)' }), run(2, { status: 'completed' }), run(3), run(4), run(5)];
  const jobsByRun = {
    1: jobs('pending'), 2: jobs('pending'), 3: jobs('pending', { gate: 'failure' }),
    4: [{ name: 'should-deploy', status: 'in_progress' }], // gate unfinished
    5: [{ name: 'should-deploy', status: 'completed', conclusion: 'success' }, { name: 'deploy', status: 'in_progress', steps: [] }],
  };
  assert.deepEqual(decide({ selfRunId: 20, runs, jobsByRun }).cancel, []);
});
test('only main: non-main targets kept, non-main canceller cancels nothing', () => {
  assert.deepEqual(decide({ selfRunId: 20, runs: [run(10, { head_branch: 'feature' })], jobsByRun: { 10: jobs('pending') } }).cancel, []);
  assert.deepEqual(decide({ selfRunId: 20, selfBranch: 'feature', runs: [run(10)], jobsByRun: { 10: jobs('pending') } }).cancel, []);
});
test('fails open on missing inputs / jobs', () => {
  assert.deepEqual(decide({}).cancel, []);
  assert.deepEqual(decide({ selfRunId: 20, runs: [run(10)], jobsByRun: {} }).cancel, []);
});
test('31-run stack: the newest run supersedes every pending predecessor', () => {
  const runs = [], jobsByRun = {};
  for (let i = 1; i <= 31; i++) { runs.push(run(i)); jobsByRun[i] = jobs(i <= 5 ? 'completed' : 'pending'); }
  const d = decide({ selfRunId: 32, runs, jobsByRun });
  assert.equal(d.cancel.length, 26);
  assert.ok(!d.cancel.includes(5));
});

test('workflow wiring: step runs in deploy job before the build, fail-open, gate untouched', () => {
  const y = readFileSync(new URL('../../.github/workflows/vercel-deploy.yml', import.meta.url), 'utf8');
  assert.match(y, /node scripts\/deploy-coalesce-gate\.js/);
  const at = y.indexOf('deploy-coalesce-gate.js');
  assert.ok(at > y.indexOf('      - name: Build\n') && at < y.indexOf('      - name: Deploy to Production\n'), 'must run after Build, before Deploy');
  const step = y.slice(y.lastIndexOf('      - name: ', at), at);
  assert.match(step, /continue-on-error: true/);
  assert.match(step, /DEPLOY_COALESCE_DISABLED/);
});

// --- BRO-8236 part 2: overtaken routine runs stop before upload ---
const { redundantRoutineDeploy, olderRunUploading } = require('./deploy-coalesce.js');
const T0 = Date.UTC(2026, 10, 26, 6, 0, 0);
const BASE = 'broadwayscore-base.vercel.app';
const routine = (o = {}) => ({ urgent: 'false', reason: 'content-changed', codeChanged: 'false', nowMs: T0 + 10 * 60e3, selfRunId: 20, runs: [], jobsByRun: {}, deployments: [], baselineUrl: BASE, baselineCreatedMs: T0, ...o });
const dep = (url, created, state = 'READY') => ({ url, created, state });

test('BRO-8236: routine run stops when Vercel has a newer non-failed prod deploy than its baseline', () => {
  for (const state of ['READY', 'BUILDING', 'QUEUED', 'INITIALIZING']) {
    const v = redundantRoutineDeploy(routine({ deployments: [dep(BASE, T0), dep('other.vercel.app', T0 + 9 * 60e3, state)] }));
    assert.equal(v.stop, true, state);
    assert.match(v.why, /newer-deployment other\.vercel\.app/);
  }
});
test('BRO-8236: the baseline itself, failed deploys and older deploys do not stop it', () => {
  const deployments = [dep(BASE, T0), dep('err.vercel.app', T0 + 60e3, 'ERROR'), dep('can.vercel.app', T0 + 60e3, 'CANCELED'), dep('old.vercel.app', T0 - 10 * 60e3)];
  assert.deepEqual(redundantRoutineDeploy(routine({ deployments })), { stop: false, why: 'not-overtaken' });
});
test('BRO-8236: urgent runs (opening-night reveal, go-live-now) never stop', () => {
  const deployments = [dep('other.vercel.app', T0 + 60e3)];
  for (const urgent of ['true', true, '', undefined, null]) {
    assert.equal(redundantRoutineDeploy(routine({ urgent, deployments })).stop, false, String(urgent));
  }
});
test('BRO-8236: code-changed without SHA proof and fail-open reasons never stop', () => {
  const deployments = [dep('other.vercel.app', T0 + 60e3)];
  for (const reason of ['code-changed', 'explicit-ship', 'no-baseline-fail-open', 'diff-error-fail-open', 'kill-switch', '', undefined]) {
    assert.equal(redundantRoutineDeploy(routine({ reason, deployments })).stop, false, String(reason));
  }
  for (const reason of ['content-changed', 'data-changed', 'staleness-backstop']) {
    assert.equal(redundantRoutineDeploy(routine({ reason, deployments })).stop, true, reason);
  }
});
test('BRO-8236: an older run inside Deploy to Production stops a routine run; a newer one does not', () => {
  const up = [{ name: 'should-deploy', status: 'completed', conclusion: 'success' }, { name: 'deploy', status: 'in_progress', steps: [{ name: 'Deploy to Production', status: 'in_progress' }] }];
  assert.equal(redundantRoutineDeploy(routine({ runs: [run(10)], jobsByRun: { 10: up } })).why, 'older-run-uploading 10');
  // pre-warm runs upload too, so they count here (they are only exempt from being cancelled)
  assert.equal(olderRunUploading({ selfRunId: 20, runs: [run(10, { display_title: 'Deploy to Vercel (pre-warm for run 5)' })], jobsByRun: { 10: up } }), 10);
  assert.equal(redundantRoutineDeploy(routine({ runs: [run(30)], jobsByRun: { 30: up } })).stop, false, 'newer run: older wins, both never stop');
  assert.equal(redundantRoutineDeploy(routine({ runs: [run(10)], jobsByRun: { 10: jobs('pending') } })).stop, false, 'not uploading yet');
  assert.equal(redundantRoutineDeploy(routine({ runs: [run(10, { head_branch: 'x' })], jobsByRun: { 10: up } })).stop, false, 'non-main');
});
test('BRO-8236: missing data fails open (no stop)', () => {
  assert.equal(redundantRoutineDeploy({}).stop, false);
  assert.equal(redundantRoutineDeploy(routine({ deployments: null })).stop, false);
  assert.equal(redundantRoutineDeploy(routine({ baselineCreatedMs: NaN, deployments: [dep('o.vercel.app', T0 + 1)] })).stop, false);
  assert.equal(redundantRoutineDeploy(routine({ baselineUrl: '', deployments: [dep('o.vercel.app', T0 + 1)] })).stop, false);
});
test('BRO-8236 wiring: gate exports urgent + baseline, coalesce step reads them, stop step dispatches then cancels before upload', () => {
  const y = readFileSync(new URL('../../.github/workflows/vercel-deploy.yml', import.meta.url), 'utf8');
  for (const k of ['urgent', 'baseline_url', 'baseline_created_ms']) {
    assert.ok(y.includes(`${k}: \${{ steps.check.outputs.${k} }}`), `should-deploy output ${k}`);
  }
  for (const [k, o] of [['URGENT', 'urgent'], ['REASON', 'reason'], ['CODE_CHANGED', 'code_changed'], ['BASELINE_URL', 'baseline_url'], ['BASELINE_CREATED_MS', 'baseline_created_ms'], ['REVEAL_BLOB', 'reveal_blob'], ['NO_REVEAL_BLOB', 'no_reveal_blob']]) {
    assert.ok(y.includes(`GATE_${k}: \${{ needs.should-deploy.outputs.${o} || steps.prewarm.outputs.${o} }}`), k);
  }
  assert.ok(y.includes('BUILT_REVIEWS_BLOB: ${{ steps.data_sha.outputs.reviews_sha }}'), 'the stop judges the reviews this run built');
  assert.match(y, /grep -E '[^']*\|no_reveal_blob\)=/, 'the pre-warm gate passes its verdict on');
  const stop = y.indexOf('      - name: Stop overtaken routine deploy\n');
  assert.ok(stop > y.indexOf('deploy-coalesce-gate.js') && stop < y.indexOf('      - name: Deploy to Production\n'), 'stop step between coalesce and Deploy');
  const body = y.slice(stop, y.indexOf('      - name: Deploy to Production\n'));
  assert.match(body, /if: steps\.coalesce\.outputs\.redundant == 'true'/);
  assert.ok(body.indexOf('-f source=deferred') < body.indexOf('gh run cancel'), 'follow-up dispatched before self-cancel');
  assert.match(body, /dispatch failed, deploying/);
});

test('BRO-8236: code change without SHA proof or unknown code state never stops', () => {
  const deployments = [dep('other.vercel.app', T0 + 60e3)];
  for (const codeChanged of ['true', '', undefined, null]) {
    assert.equal(redundantRoutineDeploy(routine({ codeChanged, deployments })).stop, false, String(codeChanged));
  }
});
test('BRO-8236: a stuck in-flight Vercel deploy (>20 min) does not suppress shipping; a stale READY one still counts', () => {
  const late = T0 + 60 * 60e3;
  assert.equal(redundantRoutineDeploy(routine({ nowMs: late, deployments: [dep('stuck.vercel.app', T0 + 60e3, 'BUILDING')] })).stop, false);
  assert.equal(redundantRoutineDeploy(routine({ nowMs: late, deployments: [dep('done.vercel.app', T0 + 60e3, 'READY')] })).stop, true);
});
test('BRO-8236: the gate script decides before cancelling, and a stopping run cancels nothing', () => {
  const g = readFileSync(new URL('../deploy-coalesce-gate.js', import.meta.url), 'utf8');
  const verdictAt = g.indexOf('verdict = redundantRoutineDeploy(');
  const cancelAt = g.indexOf("gh(['run', 'cancel'");
  assert.ok(verdictAt > 0 && cancelAt > verdictAt, 'verdict computed before any cancel');
  assert.match(g.slice(verdictAt, cancelAt), /if \(verdict\.stop\) return;/);
  assert.match(g, /redundant=\$\{verdict\.stop && !dryRun\}/, 'dry run never stops a run');
});

test('BRO-8236: baseline url compares by host, so a https:// or trailing-slash baseline is still excluded', () => {
  const deployments = [dep(BASE, T0 + 1000)];
  for (const baselineUrl of [`https://${BASE}`, `${BASE}/`, BASE.toUpperCase()]) {
    assert.equal(redundantRoutineDeploy(routine({ baselineUrl, deployments })).stop, false, baselineUrl);
  }
});

test('BRO-9194: a second code-changed run at the same head is stopped', () => {
  const sha = 'a'.repeat(40);
  const uploading = [{ name: 'deploy', status: 'in_progress', steps: [{ name: 'Deploy to Production', status: 'in_progress' }] }];
  const verdict = redundantRoutineDeploy(routine({
    reason: 'code-changed', codeChanged: 'true', headSha: sha,
    runs: [run(10, { head_sha: sha })], jobsByRun: { 10: uploading },
  }));
  assert.equal(verdict.stop, true);
});

test('BRO-9194: a newer head is not stopped by an older in-flight head', () => {
  const uploading = [{ name: 'deploy', status: 'in_progress', steps: [{ name: 'Deploy to Production', status: 'in_progress' }] }];
  const verdict = redundantRoutineDeploy(routine({
    reason: 'code-changed', codeChanged: 'true', headSha: 'b'.repeat(40),
    runs: [run(10, { head_sha: 'a'.repeat(40) })], jobsByRun: { 10: uploading },
    isAncestor: (base, head) => base === 'a'.repeat(40) && head === 'b'.repeat(40),
  }));
  assert.equal(verdict.stop, false);
});

test('BRO-9194: a descendant deploy covers the head, but missing proof fails open', () => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  const isAncestor = (base, head) => base === a && head === b;
  const deployment = { ...dep('other.vercel.app', T0 + 60e3, 'BUILDING'), meta: { githubCommitSha: b } };
  const input = routine({ reason: 'code-changed', codeChanged: 'true', headSha: a, deployments: [deployment], isAncestor });
  assert.equal(redundantRoutineDeploy(input).stop, true);
  assert.equal(redundantRoutineDeploy({ ...input, headSha: b, deployments: [{ ...deployment, meta: { githubCommitSha: a } }] }).stop, false);
  assert.equal(redundantRoutineDeploy({ ...input, isAncestor: () => { throw new Error('unknown'); } }).stop, false);
  assert.equal(redundantRoutineDeploy({ ...input, headSha: '' }).stop, false);
});

test('BRO-9194: gate passes its SHA and compares commit ancestry', () => {
  const g = readFileSync(new URL('../deploy-coalesce-gate.js', import.meta.url), 'utf8');
  assert.match(g, /headSha: process\.env\.GATE_HEAD_SHA \|\| process\.env\.GITHUB_SHA/);
  assert.match(g, /compare\/\$\{key\}/);
  assert.match(g, /isAncestor,/);
});

// BRO-9351: a routine run must not cancel an older urgent run (2026-12-14: land run cancelled urgent run mid-Build).
test('BRO-9351: routine self keeps older urgent and lane runs; urgent self still supersedes them', () => {
  const runs = [run(1, { display_title: 'Deploy to Vercel (urgent)' }), run(2, { display_title: 'Deploy to Vercel (lane press-night)' }), run(3)];
  const jobsByRun = { 1: jobs('pending'), 2: jobs('pending'), 3: jobs('pending') };
  assert.deepEqual(decide({ selfRunId: 20, selfUrgent: false, runs, jobsByRun }).cancel, [3]);
  assert.deepEqual(decide({ selfRunId: 20, selfUrgent: true, runs, jobsByRun }).cancel, [1, 2, 3]);
});

test('BRO-9351: workflow marks urgent runs in run-name, gate passes selfUrgent, should-deploy collapses stacked dispatches by class', () => {
  const y = readFileSync(new URL('../../.github/workflows/vercel-deploy.yml', import.meta.url), 'utf8');
  assert.match(y, /run-name:.*Deploy to Vercel \(urgent\)/);
  assert.match(readFileSync(new URL('../deploy-coalesce-gate.js', import.meta.url), 'utf8'), /selfUrgent, runs/);
  const gate = y.slice(y.indexOf('  should-deploy:'), y.indexOf('  deploy:\n'));
  assert.match(gate, /cancel-in-progress: false/);
  // The collapse group is evaluated as GitHub would: only routine triggers share it, everything else is unique per run.
  const expr = gate.match(/group: \$\{\{ (.*) \}\}/)[1];
  const groupFor = ({ event, source = '', waitFor = '', off = '' }) => {
    const github = { event_name: event, run_id: 77 };
    const inputs = { source, wait_for_run: waitFor };
    const vars = { DEPLOY_GATE_COLLAPSE_DISABLED: off };
    const format = (f, ...a) => f.replace(/\{(\d)\}/g, (_, n) => a[n]);
    const contains = (arr, v) => arr.includes(v);
    const fromJSON = JSON.parse;
    return new Function('github', 'inputs', 'vars', 'format', 'contains', 'fromJSON', `return (${expr});`)(github, inputs, vars, format, contains, fromJSON);
  };
  const UNIQUE = 'deploy-gate-run-77';
  for (const src of ['', 'land', 'deferred']) assert.equal(groupFor({ event: 'workflow_dispatch', source: src }), 'deploy-gate-routine');
  assert.equal(groupFor({ event: 'schedule' }), 'deploy-gate-routine');
  for (const src of URGENT_SOURCES) assert.equal(groupFor({ event: 'workflow_dispatch', source: src }), UNIQUE, `${src} must never be evictable`);
  assert.equal(groupFor({ event: 'workflow_run' }), UNIQUE);
  assert.equal(groupFor({ event: 'workflow_dispatch', source: 'land', waitFor: '123' }), UNIQUE, 'pre-warm owns its group');
  assert.equal(groupFor({ event: 'workflow_dispatch', source: 'land', off: 'true' }), UNIQUE, 'kill switch');
  // One source list for the run-name marker: must equal the gate's URGENT_SOURCES.
  const lists = [...y.matchAll(/fromJSON\('(\[[^']*\])'\)/g)].map((m) => JSON.parse(m[1])).filter((l) => l.length > 3);
  assert.equal(lists.length, 1, 'run-name carries the urgent list');
  assert.deepEqual(lists[0], URGENT_SOURCES);
  assert.match(y, /workflow_run\.name == 'Rebuild Reviews \(Fast\)' && 'Deploy to Vercel \(urgent\)'/);
});

// ---- BRO-10386 ----
const FLOOR = 30 * 60e3;
const codeRun = (o = {}) => routine({ reason: 'code-changed', codeChanged: 'true', headSha: 'b'.repeat(40), isAncestor: () => false, codeFloorMs: FLOOR, ...o });
test('BRO-10386: a landing is stopped when another deploy just went up, even one without its commit', () => {
  const deployments = [dep('other.vercel.app', T0 + 9 * 60e3)];
  assert.equal(redundantRoutineDeploy(codeRun({ deployments })).stop, true);
  assert.equal(redundantRoutineDeploy(codeRun({ deployments, codeFloorMs: 0 })).stop, false, 'floor off: SHA proof only');
  assert.equal(redundantRoutineDeploy(codeRun({ deployments, nowMs: T0 + 50 * 60e3 })).stop, false, 'outside the floor it ships');
  assert.equal(redundantRoutineDeploy(codeRun({ deployments: [dep('bad.vercel.app', T0 + 9 * 60e3, 'ERROR')] })).stop, false, 'a failed deploy holds nothing');
  assert.equal(redundantRoutineDeploy(codeRun({ deployments, urgent: 'true' })).stop, false);
  const up = [{ name: 'deploy', status: 'in_progress', steps: [{ name: 'Deploy to Production', status: 'in_progress' }] }];
  assert.equal(redundantRoutineDeploy(codeRun({ runs: [run(10, { head_sha: 'a'.repeat(40) })], jobsByRun: { 10: up } })).stop, true);
});
test('BRO-10386: a private-data reveal stops only when the review data it BUILT is already live', () => {
  const blob = 'c'.repeat(40);
  const at = T0 + 9 * 60e3;
  const v = (d) => redundantRoutineDeploy(codeRun({ urgent: 'true', reason: 'core-reveal', codeChanged: '', revealBlob: 'e'.repeat(40), builtBlob: blob, deployments: [d] })).stop;
  assert.equal(v({ ...dep('same.vercel.app', at), meta: { reviewsBlobSha: blob } }), true);
  assert.equal(v({ ...dep('same.vercel.app', at, 'BUILDING'), meta: { reviewsBlobSha: blob } }), false, 'an in-flight deploy can still fail');
  assert.equal(v({ ...dep('gate-time.vercel.app', at), meta: { reviewsBlobSha: 'e'.repeat(40) } }), false, 'the reviews read at gate time are not the ones built');
  assert.equal(v({ ...dep('older.vercel.app', at), meta: { reviewsBlobSha: 'd'.repeat(40) } }), false);
  assert.equal(v(dep('unstamped.vercel.app', at)), false);
  assert.equal(v({ ...dep('failed.vercel.app', at, 'ERROR'), meta: { reviewsBlobSha: blob } }), false);
});
test('BRO-10386: a routine run stops only when the reviews it built are proven to hold no reveal', () => {
  const [seen, late] = ['c'.repeat(40), 'd'.repeat(40)];
  const newer = dep('newer.vercel.app', T0 + 9 * 60e3);
  for (const base of [routine, codeRun]) {
    const v = (o) => redundantRoutineDeploy(base({ deployments: [newer], noRevealBlob: seen, ...o }));
    assert.equal(v({ builtBlob: seen }).stop, true);
    assert.equal(v({ builtBlob: late }).why, 'built-reviews-not-proven', 'a review landed between the gate and the checkout');
    assert.equal(v({ builtBlob: seen, noRevealBlob: '' }).stop, false, 'the review check failed: unknown ships');
    assert.equal(v({ builtBlob: '', noRevealBlob: '' }).stop, false, 'unknown build data ships');
    assert.equal(v({ builtBlob: late, deployments: [{ ...newer, meta: { reviewsBlobSha: late } }] }).stop, true, 'those reviews are already live');
  }
});
test('BRO-10386: a promoted run cannot cancel /go-live-now, and a pre-warm run cancels nothing', () => {
  const g = readFileSync(new URL('../deploy-coalesce-gate.js', import.meta.url), 'utf8');
  assert.match(g, /const selfUrgent = process\.env\.GATE_URGENT === 'true' && !process\.env\.GATE_REVEAL_BLOB;/);
  assert.match(g, /if \(process\.env\.COALESCE_PREWARM !== '1'\) coalesce = decide\(/);
  const urgentRun = run(10, { display_title: 'Deploy to Vercel (urgent)' });
  assert.deepEqual(decide({ selfRunId: 20, selfUrgent: false, runs: [urgentRun], jobsByRun: { 10: jobs('pending') } }).cancel, []);
  const y = readFileSync(new URL('../../.github/workflows/vercel-deploy.yml', import.meta.url), 'utf8');
  assert.match(y, /GATE_HEAD_SHA: \$\{\{ steps\.prewarm\.outputs\.head_sha \}\}/);
  assert.match(y, /COALESCE_PREWARM: \$\{\{ inputs\.wait_for_run && '1' \|\| '' \}\}/);
  assert.match(y, /grep -E '\^\(reason\|urgent\|code_changed\|baseline_url\|baseline_created_ms\|reveal_blob\|no_reveal_blob\)=' "\$GATE_OUT" >> "\$GITHUB_OUTPUT"/);
});
