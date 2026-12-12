import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const wd = require('../../scripts/lib/press-night-watchdog');
const collection = require('../../scripts/lib/poller-needs-collection');
const sweep = require('../../scripts/lib/post-lane-sweep');
const NOW = Date.parse('2026-11-12T12:00:00Z');
const review = { url: 'https://example.org/review', contentTier: 'stub', firstSeenAt: '2026-11-12T10:00:00Z' };

test('collection excludes marked paywalls and old or undated stubs, preserving recent recoverable text', () => {
  const needs = (r) => collection.reviewNeedsCollection(r, new Map(), { nowMs: NOW });
  assert.equal(needs(review), true);
  assert.equal(needs({ ...review, incompleteReason: 'paywall', contentTier: 'excerpt' }), false);
  assert.equal(needs({ ...review, firstSeenAt: '2026-11-01T00:00:00Z' }), false);
  assert.equal(needs({ ...review, firstSeenAt: null }), false);
  assert.equal(needs({ ...review, firstSeenAt: 'bad date', collectedAt: '2026-11-12T10:00:00Z' }), true);
  assert.equal(needs({ ...review, firstSeenAt: '2026-11-05T12:00:00Z' }), false, 'seven day boundary');
  assert.equal(needs({ ...review, firstSeenAt: '2026-11-13T00:00:00Z' }), false, 'future stamp');
  assert.equal(needs({ ...review, contentTier: 'truncated' }), true);
  assert.equal(needs({ ...review, contentTier: 'complete' }), false);
});

function ports(overrides = {}) {
  const calls = [];
  return { calls, claim: () => ({ ok: true }),
    dispatch: () => { calls.push('dispatch'); throw Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }); },
    reconcile: () => { calls.push('list'); return true; },
    mark: () => { calls.push('mark'); return { ok: true }; },
    unclaim: () => { calls.push('unclaim'); return { ok: true }; },
    ...overrides };
}

test('a timeout accepted by GitHub is reconciled before any resend or unclaim', () => {
  const p = ports();
  const result = wd.claimThenDispatch(p);
  assert.equal(result.sent, true);
  assert.equal(result.spent, true);
  assert.deepEqual(p.calls, ['dispatch', 'list', 'mark']);
});

test('failed dispatches with readable empty run lists release the slot for retry', () => {
  for (const error of ['HTTP 502', 'getaddrinfo ENOTFOUND api.github.com', 'ECONNREFUSED', 'ETIMEDOUT']) {
    const p = ports();
    p.dispatch = () => { p.calls.push('dispatch'); throw new Error(error); };
    p.reconcile = () => { p.calls.push('list'); return false; };
    const result = wd.claimThenDispatch(p);
    assert.equal(result.sent, false);
    assert.equal(result.spent, false, error);
    assert.equal(result.uncertain, undefined);
    assert.equal(result.unclaimed, true);
    assert.equal(sweep.dispatchExitCode(result), 1);
    assert.deepEqual(p.calls, ['dispatch', 'list', 'list', 'list', 'unclaim']);
  }
});

test('one successful empty run-list read permits retry even when the other reads fail', () => {
  for (const readableIndex of [0, 1, 2]) {
    const p = ports();
    let reads = 0;
    p.reconcile = () => {
      p.calls.push('list');
      if (reads++ === readableIndex) return false;
      throw new Error('offline');
    };
    const result = wd.claimThenDispatch(p);
    assert.equal(result.spent, false);
    assert.equal(result.uncertain, undefined);
    assert.deepEqual(p.calls, ['dispatch', 'list', 'list', 'list', 'unclaim']);
  }
});

test('unknown acceptance retains the slot only when every run-list read fails', () => {
  const p = ports();
  p.reconcile = () => { p.calls.push('list'); throw new Error('offline'); };
  const result = wd.claimThenDispatch(p);
  assert.equal(result.sent, false);
  assert.equal(result.spent, true);
  assert.equal(result.uncertain, true);
  assert.deepEqual(p.calls, ['dispatch', 'list', 'list', 'list', 'mark']);
});

test('unclaimed recovery returns uncertainty only when run lists cannot be read', () => {
  for (const unavailable of [false, true]) {
    const result = wd.dispatchWithRecovery({
      dispatch: () => { throw new Error('HTTP 502'); },
      reconcile: () => { if (unavailable) throw new Error('offline'); return false; },
    });
    assert.equal(result.sent, false);
    assert.equal(result.uncertain === true, unavailable);
  }
});

test('a definite dispatch rejection releases its claim for another attempt', () => {
  const p = ports({ dispatch: () => { throw new Error('HTTP 422: invalid input'); } });
  const result = wd.claimThenDispatch(p);
  assert.equal(result.spent, false);
  assert.deepEqual(p.calls, ['unclaim']);
});

test('contended claims retry, dispatch once on success, and remain retryable on exhaustion', () => {
  let attempts = 0, sends = 0;
  const p = ports({ claim: () => ++attempts < 3 ? { ok: false, reason: 'cas-contended' } : { ok: true },
    dispatch: () => { sends++; return true; } });
  assert.equal(wd.claimThenDispatch(p).sent, true);
  assert.equal(attempts, 3);
  assert.equal(sends, 1);
  attempts = 0;
  const failed = wd.claimThenDispatch(ports({ claim: () => { attempts++; return { ok: false, reason: 'cas-contended' }; } }));
  assert.equal(attempts, 3);
  assert.equal(failed.spent, false);
  assert.equal(sweep.dispatchExitCode(failed), 1, 'sweep returns a retryable nonzero exit after claim exhaustion');
  assert.equal(sweep.dispatchExitCode({ sent: false, spent: false, reason: 'not claimed (claim-in-flight)' }), 1);
  assert.equal(sweep.dispatchExitCode({ sent: false, spent: true }), 0);
});

test('timeout reconciliation polls boundedly for delayed run visibility without resending', () => {
  let lists = 0, sends = 0;
  const waits = [];
  const result = wd.dispatchWithRecovery({
    dispatch: () => { sends++; throw new Error('HTTP 502'); },
    reconcile: () => ++lists === 3,
    wait: (ms) => waits.push(ms),
  });
  assert.equal(result.sent, true);
  assert.equal(sends, 1);
  assert.equal(lists, 3);
  assert.deepEqual(waits, [5000, 10000]);
});

test('run reconciliation rejects old, auto, other-show and other-workflow runs', () => {
  const workflow = 'opening-night-poller.yml';
  const run = { workflow, displayTitle: 'Opening Night Poller \u2014 wanted-2022', createdAt: new Date(NOW).toISOString() };
  const find = (runs) => wd.findDispatchedRun(runs, { workflow, showId: 'wanted-2022', sinceMs: NOW });
  assert.equal(find([{ ...run, createdAt: new Date(NOW - 1000).toISOString() }]), undefined);
  assert.equal(find([{ ...run, displayTitle: 'Opening Night Poller \u2014 auto' }]), undefined);
  assert.equal(find([{ ...run, displayTitle: 'Opening Night Poller \u2014 other-show' }]), undefined);
  assert.equal(find([{ ...run, workflow: 'other.yml' }]), undefined);
  assert.equal(find([run]), run);
});

test('the production reconciliation port reads dispatch runs with one REST request', () => {
  const calls = [];
  const result = wd.reconcileDispatchRun({ workflow: 'opening-night-poller.yml', showId: 'wanted-2022', sinceMs: NOW,
    gh: (args) => {
      calls.push(args);
      return JSON.stringify({ workflow_runs: [{ display_title: 'Opening Night Poller \u2014 wanted-2022', created_at: new Date(NOW).toISOString() }] });
    },
  });
  assert.ok(result);
  assert.deepEqual(calls, [['api', 'repos/thomaspryor/Broadwayscore/actions/workflows/opening-night-poller.yml/runs?per_page=60&event=workflow_dispatch']]);
});

test('sweep slot is spent only on exit 0, retried a bounded number of times, never for bad args', () => {
  assert.deepEqual(sweep.sweepRetryDecision({ attempts: 0, exitCode: 0 }), { fired: true, sleepS: 0 });
  assert.deepEqual(sweep.sweepRetryDecision({ attempts: 1, exitCode: 1 }), { fired: false, sleepS: 120 });
  assert.deepEqual(sweep.sweepRetryDecision({ attempts: 2, exitCode: 1 }), { fired: false, sleepS: 120 });
  assert.equal(sweep.sweepRetryDecision({ attempts: sweep.SWEEP_MAX_ATTEMPTS, exitCode: 1 }).fired, true);
  assert.equal(sweep.sweepRetryDecision({ attempts: 1, exitCode: 2 }).fired, true);
});

test('press-night-clock keeps a failed sweep unfired via the helper, set -e safe', async () => {
  const { readFileSync } = await import('node:fs');
  const yml = readFileSync(new URL('../../.github/workflows/press-night-clock.yml', import.meta.url), 'utf8');
  assert.match(yml, /post-lane-sweep\.js[^\n]*\|\| RC=\$\?/);
  assert.match(yml, /retry-decision --attempts=/);
  assert.match(yml, /retry-decision[^\n]*\|\| echo "1 0"/, 'a failing helper must fail open');
  assert.match(yml, /SWEEP_SLEEP"? =~ \^\[0-9\]\+\$/, 'sleep arg validated');
});

test('retry-decision CLI prints "<fired> <sleepS>" and is silent when only required', async () => {
  const { execFileSync } = await import('node:child_process');
  const run = (a, e) => execFileSync('node', ['scripts/lib/post-lane-sweep.js', 'retry-decision', `--attempts=${a}`, `--exit=${e}`], { encoding: 'utf8' }).trim();
  assert.equal(run(1, 1), '0 120');
  assert.equal(run(3, 1), '1 0');
  assert.equal(run(0, 0), '1 0');
  assert.equal(execFileSync('node', ['-e', "require('./scripts/lib/post-lane-sweep')"], { encoding: 'utf8' }), '');
});

// BRO-9020: run-title markers
const marker = require('../../scripts/lib/poller-run-marker');
const embargoShot = require('../../scripts/lib/embargo-shot');
const preemption = require('../../scripts/lib/express-preemption');
const SHOW = 'some-show-2026';
const R = (id, displayTitle, extra = {}) => ({ databaseId: id, displayTitle, createdAt: '2026-12-10T01:30:00Z', status: 'completed', conclusion: 'success', ...extra });

test('find_new_run picks only the run carrying this dispatcher marker', () => {
  const runs = [
    R(105, `Opening Night Poller [o9-1-2] — ${SHOW}`), // another dispatcher, newer
    R(103, `Opening Night Poller [o9-1-1] — ${SHOW}`), // ours
    R(101, `Opening Night Poller [o9-1-1] — ${SHOW}`), // ours but older than pre
    R(104, `Opening Night Poller — ${SHOW}`),        // unmarked
  ];
  assert.equal(marker.pickOwnRun(runs, { pre: 102, marker: 'o9-1-1', suffix: SHOW }), 103);
  assert.equal(marker.pickOwnRun(runs, { pre: 102, marker: 'o9-1-3', suffix: SHOW }), null);
  assert.equal(marker.pickOwnRun(runs, { pre: 102, marker: 'o9-1-1', suffix: 'other-show' }), null);
  assert.equal(marker.pickOwnRun(runs, { pre: 0, marker: '', suffix: SHOW }), null);
});

test('pollerRunsSince ignores pollers that are not sweep runs', () => {
  const slot = Date.parse('2026-12-10T01:00:00Z');
  const runs = [R(1, `Opening Night Poller — ${SHOW}`), R(2, `Opening Night Poller [o9-1-1] — ${SHOW}`)];
  assert.equal(sweep.pollerRunsSince(runs, SHOW, slot).length, 0);
  const sw = R(3, `Opening Night Poller [collect_existing] — ${SHOW}`);
  assert.deepEqual(sweep.pollerRunsSince([...runs, sw], SHOW, slot).map((r) => r.databaseId), [3]);
  const d = sweep.decideSweep({ showId: SHOW, kind: 'sw1', embargoMs: slot - 30 * 60000 + 0, nowMs: slot + 3600000, leaseState: null, runs, disabled: false });
  assert.equal(d.action, 'dispatch', 'an unrelated poller must not skip the slot');
});

test('every title consumer still reads a marked title', () => {
  const t = `Opening Night Poller [collect_existing] [o9-1-1] — ${SHOW}`;
  assert.equal(marker.isPollerRunFor(R(1, t), SHOW), true);
  assert.equal(embargoShot.isPollerRunFor(R(1, t), SHOW), true);
  const tm = `Opening Night Poller [o9-1-1] \u2014 ${SHOW}`;
  assert.equal(marker.isTargetedPollerTitle(tm, SHOW), true);
  assert.equal(marker.isTargetedPollerTitle(`Opening Night Poller — ${SHOW}`, SHOW), true);
  assert.equal(marker.isTargetedPollerTitle(`Opening Night Poller — x-${SHOW}`, SHOW), false);
  assert.deepEqual(preemption.planRedispatch('opening-night-poller.yml', tm).fields, { show_id: SHOW });
  const found = wd.findDispatchedRun([{ workflow: 'opening-night-poller.yml', displayTitle: tm, createdAt: '2026-12-10T01:30:00Z' }], { workflow: 'opening-night-poller.yml', showId: SHOW, sinceMs: 0 });
  assert.ok(found, 'the watchdog recognises a marked dispatch');
});

test('run-name renders the tags before the dash and the workflow declares the input', async () => {
  const fs = await import('node:fs');
  const y = fs.readFileSync(new URL('../../.github/workflows/opening-night-poller.yml', import.meta.url), 'utf8');
  assert.match(y, /run-name: Opening Night Poller\$\{\{ inputs\.collect_existing && ' \[collect_existing\]' \|\| '' \}\}\$\{\{ inputs\.dispatch_marker && format\(' \[\{0\}\]', inputs\.dispatch_marker\) \|\| '' \}\} — \$\{\{ inputs\.show_id \|\| 'auto' \}\}/);
  assert.match(y, /\n {6}dispatch_marker:/);
  const o = fs.readFileSync(new URL('../../.github/workflows/opening-night-orchestrator.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(o, /\$\(next_marker\)/, 'next_marker in a subshell never advances its counter');
  assert.match(o, /find_new_run "\$pre" "\$id" "\$mk"/);
  assert.match(o, /-f dispatch_marker="\$mk"/);
});

test('every orchestrator poller dispatch carries a marker and adopts by marker, never "newest run != pre" (BRO-9020 loop path)', async () => {
  const fs = await import('node:fs');
  const o = fs.readFileSync(new URL('../../.github/workflows/opening-night-orchestrator.yml', import.meta.url), 'utf8');
  const dispatches = o.match(/gh workflow run opening-night-poller\.yml[^\n]*/g) || [];
  assert.ok(dispatches.length >= 3, 'expected the parallel and loop dispatches');
  for (const d of dispatches) assert.match(d, /dispatch_marker=/, `unmarked poller dispatch: ${d}`);
  assert.doesNotMatch(o, /LATEST_ID" != "\$PRE_DISPATCH_ID"/, 'loop path must not adopt the newest run');
  assert.match(o, /find_new_run "\$PRE_DISPATCH_ID" "\$LOOP_SUFFIX" "\$MK_LOOP"/);
});
