// BRO-8739: sharding, locking, cap and pass-spacing logic of the full-backlog URL_FIND sweep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const W = require('./gap-url-find-sweep.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const UF = require('./gap-url-find.js');
const PO = require('./gap-plan-order.js');

const keys = Array.from({ length: 4000 }, (_, i) => `show-${i % 97}/outlet-${i}--critic.json`);

test('shards: every review in exactly one shard, stable, roughly even', () => {
  for (const n of [1, 2, 4, 7]) {
    const counts = new Array(n).fill(0);
    for (const k of keys) {
      const owners = Array.from({ length: n }, (_, i) => i).filter((i) => W.inShard(k, { i, n }));
      assert.equal(owners.length, 1, `${k} in ${owners.length} of ${n} shards`);
      assert.equal(W.shardOf(k, n), owners[0]);
      counts[owners[0]]++;
    }
    for (const c of counts) assert.ok(Math.abs(c - keys.length / n) < keys.length / n * 0.15, `uneven shard ${counts}`);
  }
  assert.equal(W.shardOf('a/b.json', 4), W.shardOf('a/b.json', 4));
  assert.equal(W.inShard('anything', null), true); // no --shard = every review
});

test('parseShard refuses anything malformed (a typo must never run unsharded)', () => {
  assert.deepEqual(W.parseShard('0/4'), { i: 0, n: 4 });
  assert.deepEqual(W.parseShard('3/4'), { i: 3, n: 4 });
  assert.equal(W.parseShard(null), null);
  assert.equal(W.parseShard(''), null);
  for (const bad of ['4/4', '-1/4', '1', '1/0', 'a/b', '1/4x', '0/17']) assert.throws(() => W.parseShard(bad), /shard/);
});

test('shardBudgets: slices never sum past what is left of the cap; 0-SERP shards do not run', () => {
  const caps = { serp: 3000, bd: 300 };
  const b = W.shardBudgets(caps, { serp: 0, bd: 0 }, 4);
  assert.deepEqual(b.map((x) => x.serp), [750, 750, 750, 750]);
  assert.equal(b.reduce((n, x) => n + x.bd, 0), 300);
  const odd = W.shardBudgets(caps, { serp: 2995, bd: 299 }, 4);
  assert.equal(odd.reduce((n, x) => n + x.serp, 0), 5);
  assert.equal(odd.reduce((n, x) => n + x.bd, 0), 1);
  // a shard with no Bright Data left does not run (BD_REQ_BUDGET=0 would mean unlimited)
  assert.deepEqual(odd.map((x) => x.runnable), [true, false, false, false]);
  for (const x of odd.filter((y) => y.runnable)) assert.ok(Number(W.shardEnv({ slice: x, parentPid: 1, budgetMin: 60, backoffBaseH: 12, acceptMax: 400, n: 4 }).BD_REQ_BUDGET) > 0);
  const tail = W.shardBudgets(caps, { serp: 2998, bd: 0 }, 4);
  assert.deepEqual(tail.map((x) => x.serp), [1, 1, 0, 0]);
  assert.deepEqual(tail.map((x) => x.runnable), [true, true, false, false]);
  const over = W.shardBudgets(caps, { serp: 3500, bd: 400 }, 4);
  assert.ok(over.every((x) => x.serp === 0 && x.bd === 0 && !x.runnable));
});

test('shardSpend: a killed shard (no summary) is booked at its whole slice', () => {
  assert.deepEqual(W.shardSpend({ spend: { serp: 12, bd: 3 } }, { serp: 750, bd: 75 }), { serp: 12, bd: 3 });
  assert.deepEqual(W.shardSpend(null, { serp: 750, bd: 75 }), { serp: 750, bd: 75 });
});

test('shardEnv: every URL_FIND cap gets the slice; never a 0 the driver reads as unlimited; runs under the parent lock', () => {
  const e = W.shardEnv({ slice: { serp: 750, bd: 75 }, parentPid: 4242, budgetMin: 60, backoffBaseH: 12, acceptMax: 400, n: 4 });
  assert.equal(e.GAP_RECOVERY_RUN_LOCK_PARENT, '4242');
  assert.equal(e.GAP_RECOVERY_LANE, '1');
  assert.equal(e.GAP_RECOVERY_DISABLE_BROWSER, '1');
  assert.equal(e.SERP_QUERY_BUDGET, '750');
  assert.equal(e.GAP_URL_FIND_SERP_MAX, '750');
  assert.equal(e.BD_REQ_BUDGET, '75');
  assert.equal(e.GAP_URL_FIND_BD_MAX, '75');
  assert.equal(e.TIME_BUDGET_MIN, '60');
  assert.equal(e.GAP_URL_FIND_FREE_MAX_PER_RUN, '0');
  assert.equal(e.GAP_RECOVERY_RUN_CEILING, '100');
  // BRO-8826: the shards share one cross-process limiter per archive host, so no per-process N x stretch
  assert.equal(Number(e.GAP_URL_FIND_INDEX_GAP_MS), UF.INDEX_MIN_GAP_MS);
  assert.equal(UF.indexGapMs({ GAP_URL_FIND_INDEX_GAP_MS: e.GAP_URL_FIND_INDEX_GAP_MS }), UF.INDEX_MIN_GAP_MS);
  assert.equal(UF.indexGapMs({}), UF.INDEX_MIN_GAP_MS);
  assert.equal(UF.indexGapMs({ GAP_URL_FIND_INDEX_GAP_MS: '10' }), UF.INDEX_MIN_GAP_MS); // never faster than the nightly
  for (const [k, v] of Object.entries(e)) assert.notEqual(v, undefined, k);
  assert.deepEqual(W.shardArgs({ i: 1, n: 4, limit: 40, summaryPath: '/tmp/s.json' }), ['--historic-only', '--strategy=URL_FIND', '--shard=1/4', '--summary=/tmp/s.json', '--limit=10']);
  assert.ok(!W.shardArgs({ i: 0, n: 4, limit: 0, summaryPath: 'x' }).some((a) => a.startsWith('--limit')));
});

test('stopDecision: cap, failures (never "finished"), passes, two idle passes, bounded run', () => {
  const base = { spent: { serp: 0, bd: 0 }, caps: { serp: 3000, bd: 300 }, passesDone: 0, maxPasses: 4, idlePasses: 0, failedPushes: 0, failedRounds: 0 };
  assert.equal(W.stopDecision(base).stop, false);
  assert.match(W.stopDecision({ ...base, spent: { serp: 3000, bd: 0 } }).why, /SERP cap/);
  assert.equal(W.stopDecision({ ...base, spent: { serp: 3000, bd: 0 } }).failure, false);
  assert.match(W.stopDecision({ ...base, spent: { serp: 10, bd: 300 } }).why, /Bright Data cap/);
  assert.equal(W.stopDecision({ ...base, failedPushes: 2 }).failure, true);
  assert.equal(W.stopDecision({ ...base, failedRounds: 2 }).failure, true);
  assert.equal(W.stopDecision({ ...base, failedRounds: 1 }).stop, false);
  assert.match(W.stopDecision({ ...base, passesDone: 4 }).why, /4 passes/);
  // one idle pass can be reviews in a longer backoff; two cannot
  assert.equal(W.stopDecision({ ...base, passesDone: 2, idlePasses: 1 }).stop, false);
  assert.match(W.stopDecision({ ...base, passesDone: 3, idlePasses: 2 }).why, /attempted nothing/);
  assert.match(W.stopDecision({ ...base, limited: true, passesDone: 1 }).why, /SWEEP_LIMIT/);
  assert.equal(W.stopDecision({ ...base, limited: true }).stop, false);
});

test('roundFailed: a crashed or refused shard is a failure, never an idle round; our own SIGTERM is not', () => {
  const ok = { i: 0, exit: 0, summary: { attempted: 0, error: null } };
  assert.equal(W.roundFailed([ok, { ...ok, i: 1 }]), false);
  assert.equal(W.roundFailed([ok, { i: 1, exit: 2, summary: { attempted: 0 } }]), true); // refused live env
  assert.equal(W.roundFailed([ok, { i: 1, exit: 0, summary: { attempted: 0, error: 'git conflict' } }]), true);
  assert.equal(W.roundFailed([ok, { i: 1, exit: 1, summary: null }]), true);
  assert.equal(W.roundFailed([{ i: 0, exit: 143, summary: { error: 'terminated (SIGTERM)' } }], { stopping: true }), false);
  assert.equal(W.roundFailed([{ i: 0, exit: 143, summary: { error: 'terminated (SIGTERM)' } }]), true);
});

test('roundBudgetMin: rounds never reach the nightly lock window (the real opening-window rule)', () => {
  const at = (h, m) => new Date(2026, 11, 4, h, m);
  assert.equal(W.roundBudgetMin(60, { now: at(12, 0) }), 60);
  assert.equal(W.roundBudgetMin(60, { now: at(0, 20) }), 30); // 00:20 + 30 + 15 overhead + 10 margin < 01:20 (35 would touch it)
  assert.equal(W.roundBudgetMin(60, { now: at(1, 0) }), 0);   // too close: wait
  assert.equal(W.roundBudgetMin(60, { now: at(2, 0) }), 0);   // inside the nightly window
  assert.equal(W.roundBudgetMin(60, { now: at(3, 15) }), 60);
});

test('reconcileInFlight: a crash mid-round books its spend on resume (summary, else whole slice)', () => {
  const state = { spent: { serp: 100, bd: 10 }, inFlight: { pass: 1, round: 2, shards: [{ summaryPath: 'a', slice: { serp: 700, bd: 70 } }, { summaryPath: 'b', slice: { serp: 700, bd: 70 } }] } };
  const booked = W.reconcileInFlight(state, (p) => (p === 'a' ? { spend: { serp: 40, bd: 2 } } : null));
  assert.deepEqual(booked, { serp: 740, bd: 72 });
  assert.deepEqual(state.spent, { serp: 840, bd: 82 });
  assert.equal(state.inFlight, null);
  assert.equal(W.reconcileInFlight(state, () => null), null);
});

test('pass spacing matches the driver backoff: every review of pass k is due when pass k+1 starts', () => {
  assert.deepEqual([1, 2, 3].map((k) => W.passGapHours(k, 12)), [12, 24, 48]);
  const endedAt = '2026-12-04T06:00:00.000Z';
  const state = { passes: [{ startedAt: '2026-12-04T00:00:00.000Z', endedAt }] }; // pass end = last round end
  const at = W.nextPassAt(state, 12);
  assert.equal(at, Date.parse(endedAt) + 12 * 3600e3);
  // A review tried at the very end of pass 1 (no gain): out of backoff exactly when pass 2 starts.
  const row = (ts) => ({ strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts });
  assert.equal(PO.backoffGate([row(endedAt)], 'URL_FIND', { nowMs: at, baseH: 12 }).ok, true);
  assert.equal(PO.backoffGate([row(endedAt)], 'URL_FIND', { nowMs: at - 60e3, baseH: 12 }).ok, false);
  // pass 3 after the second no-gain try
  const state2 = { passes: [...state.passes, { startedAt: new Date(at).toISOString(), endedAt: new Date(at + 6 * 3600e3).toISOString() }] };
  const at3 = W.nextPassAt(state2, 12);
  assert.equal(PO.backoffGate([row(endedAt), row(state2.passes[1].endedAt)], 'URL_FIND', { nowMs: at3, baseH: 12 }).ok, true);
  // and the URL_FIND cooldown (GAP_URL_FIND_COOLDOWN_H = base) never blocks a due pass
  const all = Object.fromEntries(UF.METHODS.map((m) => [m, 'no_candidates']));
  const ufRow = { ...row(endedAt), detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods: all } };
  assert.equal(UF.urlFindEligibility([ufRow], { nowMs: at, cooldownH: 12 }).ok, true);
});

test('URL_FIND stays eligible until 2 clean passes (one complete pass is not exhaustion; k=2 owner 2026-12-08)', () => {
  const all = Object.fromEntries(UF.METHODS.map((m) => [m, 'no_candidates']));
  const r = (ts) => ({ strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts, runId: ts, detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods: all } });
  const now = Date.parse('2026-12-10T00:00:00Z');
  assert.equal(UF.urlFindEligibility([r('2026-12-04T00:00:00Z')], { nowMs: now }).ok, true);
  assert.equal(UF.urlFindEligibility([r('2026-12-04T00:00:00Z'), r('2026-12-05T00:00:00Z')], { nowMs: now }).reason, 'url_find_exhausted');
  // NO_URL keeps the one-complete-pass rule gap-terminal closes on (no SERP spent re-searching a closable row)
  assert.equal(UF.urlFindEligibility([r('2026-12-04T00:00:00Z')], { nowMs: now, gapClass: 'NO_URL' }).reason, 'url_find_exhausted');
  // the ceiling counts complete passes only, and a found link restarts it
  const partial = (ts) => ({ ...r(ts), detail: { ...r(ts).detail, methods: { AGG_LINK: 'no_candidates', SERP: 'skipped_paid' } } });
  const sixPartial = Array.from({ length: 6 }, (_, i) => partial(`2026-11-2${i}T00:00:00Z`));
  assert.equal(UF.urlFindDone(sixPartial), false);
  const untrusted = (ts) => ({ ...r(ts), detail: { ...r(ts).detail, refusalPolicy: -1, methods: { ...all, SERP: 'candidates_refused' } } });
  const sixComplete = Array.from({ length: 6 }, (_, i) => untrusted(`2026-11-2${i}T00:00:00Z`));
  assert.equal(UF.urlFindDone(sixComplete), true);
  const found = { ...r('2026-11-23T12:00:00Z'), outcome: 'rejected', detail: { ...r('x').detail, methods: { ...all, SERP: 'found_unreadable' } } };
  assert.equal(UF.urlFindDone([...sixComplete.slice(0, 3), found, ...sixComplete.slice(3)]), false);
});

test('progress: counts, clean passes, serp lower bound, concurrent duplicates', () => {
  const all = Object.fromEntries(UF.METHODS.map((m) => [m, 'no_candidates']));
  const d = { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY };
  const rows = [
    { reviewKey: 'a/1.json', strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts: '2026-12-04T01:00:00Z', runId: 'r0', detail: { ...d, methods: all } },
    { reviewKey: 'a/2.json', strategy: 'URL_FIND', outcome: 'rejected', reason: 'too_short', ts: '2026-12-04T01:00:00Z', runId: 'r1', detail: { ...d, methods: { ...all, WAYBACK_CDX: 'found' } } },
    { reviewKey: 'a/3.json', strategy: 'URL_FIND', outcome: 'pending_push', ts: '2026-12-04T01:00:00Z', runId: 'r2', detail: { ...d, methods: { ...all, SERP: 'found' } } },
    { reviewKey: 'a/4.json', strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts: '2026-12-04T01:00:00Z', runId: 'r3', detail: { ...d, methods: { ...all, SERP: 'skipped_paid' } } },
    { reviewKey: 'a/1.json', strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts: '2026-12-04T02:00:00Z', runId: 'r9', detail: { ...d, methods: all } },
    { reviewKey: 'old/1.json', strategy: 'URL_FIND', outcome: 'no_evidence', ts: '2026-12-01T00:00:00Z', runId: 'x' },
  ];
  const p = W.progress(rows, Date.parse('2026-12-04T00:00:00Z'));
  assert.equal(p.items, 5);
  assert.equal(p.keys, 4);
  assert.equal(p.clean, 2);
  assert.equal(p.linksFound, 2);
  assert.equal(p.recovered, 1);
  assert.equal(p.serpRan, 4);
  assert.equal(p.dupConcurrent, 1);
  assert.match(W.progressLine(p, { pass: 1, spent: { serp: 0, bd: 0 } }), /5 link searches \(4 reviews\), 2 clean, 2 found a link, 1 recovered/);
});

test('checkpoint state: atomic save, resumable load, config defaults and clamps', (t) => {
  const dir = makeTmpDir(t, 'sweep-');
  const f = path.join(dir, 'state.json');
  assert.equal(W.loadState(f), null);
  const s = W.emptyState('sweep-x', { serp: 3000, bd: 300 });
  s.passes.push({ pass: 1, startedAt: 'a', endedAt: 'b', attempted: 3 });
  s.spent.serp = 99;
  W.saveState(f, s);
  assert.deepEqual(W.loadState(f), s);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']); // no tmp left behind
  const c = W.config({});
  assert.equal(c.concurrency, 4);
  assert.deepEqual(c.caps, { serp: 3000, bd: 300 });
  assert.equal(c.limit, 0);
  assert.equal(W.config({ SWEEP_CONCURRENCY: '99' }).concurrency, W.LIMITS.concurrency);
  assert.equal(W.config({ SWEEP_SERP_MAX: '0' }).caps.serp, 3000); // 0 never means unlimited
  assert.equal(W.config({ SWEEP_LIMIT: '40' }).limit, 40);
});

test('locking: shard children inherit the sweep run lock (driver rule); an outside run is refused while it is held', (t) => {
  const dir = makeTmpDir(t, 'sweep-lock-');
  const lockPath = path.join(dir, 'run.lock');
  const lockLib = path.join(path.dirname(new URL(import.meta.url).pathname), 'recovery-run-lock.js');
  const env = { ...process.env, RECOVERY_RUN_LOCK_PATH: lockPath };
  // The child applies gap-recovery-driver takeRunLock's rule: a child of the lock holder runs under it.
  const childJs = path.join(dir, 'child.js');
  fs.writeFileSync(childJs, `const L = require(${JSON.stringify(lockLib)});
if (process.env.GAP_RECOVERY_RUN_LOCK_PARENT && process.env.GAP_RECOVERY_RUN_LOCK_PARENT === String(process.ppid)) { console.log('inherit'); process.exit(0); }
try { L.acquireRunLock('outsider'); console.log('took'); } catch (e) { console.log(e.code); }
`);
  const holderJs = path.join(dir, 'holder.js');
  fs.writeFileSync(holderJs, `const L = require(${JSON.stringify(lockLib)});
const { spawnSync } = require('child_process');
L.acquireRunLock('sweep');
const run = (e) => spawnSync(process.execPath, [${JSON.stringify(childJs)}], { env: { ...process.env, ...e }, encoding: 'utf8' }).stdout.trim();
console.log(JSON.stringify({ shard: run({ GAP_RECOVERY_RUN_LOCK_PARENT: String(process.pid) }), outsider: run({ GAP_RECOVERY_RUN_LOCK_PARENT: '' }) }));
`);
  const r = spawnSync(process.execPath, [holderJs], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), { shard: 'inherit', outsider: 'ERUNLOCKBUSY' });
  assert.equal(fs.existsSync(lockPath), false); // released when the sweep exits
  // with nobody holding it, an outside run takes it
  assert.equal(spawnSync(process.execPath, [childJs], { env: { ...env, GAP_RECOVERY_RUN_LOCK_PARENT: '' }, encoding: 'utf8' }).stdout.trim(), 'took');
});

// 2026-12-04: a pass the BD cap cut short was booked as done, so the next pass waited 12h while ~3,000
// reviews had never been searched.
test('passOutcome: a cap-cut pass is not a pass; interrupted wins; a clean pass counts', () => {
  assert.equal(W.passOutcome({ stopWhy: 'Bright Data cap reached (300/300); raise SWEEP_BD_MAX to continue', rounds: [] }), 'cap');
  assert.equal(W.passOutcome({ stopWhy: 'SERP cap reached (3000/3000); raise SWEEP_SERP_MAX to continue', rounds: [] }), 'cap');
  assert.equal(W.passOutcome({ interrupted: 'SIGTERM', stopWhy: 'SERP cap reached (1/1)' }), 'interrupted');
  assert.equal(W.passOutcome({ stopWhy: undefined, rounds: [] }), 'pass');
  assert.equal(W.passOutcome({ stopWhy: 'run lock never free' }), 'pass');
});

test('sweep main loop keeps a cap-cut pass out of state.passes (source wiring)', () => {
  const src = fs.readFileSync(new URL('../gap-url-find-sweep.js', import.meta.url), 'utf8');
  const cap = src.indexOf("W.passOutcome(row) === 'cap'");
  const push = src.indexOf('state.passes.push(row)');
  assert.ok(cap > 0 && push > cap, 'the cap check must run before the pass is booked');
});

test('BRO-8856: --now starts the pass immediately; SWEEP_PASS_GAP_H=0 honoured, garbage rejected loudly', () => {
  const state = { passes: [{ startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }] };
  assert.ok(W.nextPassAt(state, 12) > Date.now());
  assert.ok(W.nextPassAt(state, 12, { now: true }) <= Date.now());
  assert.equal(W.config({ SWEEP_PASS_GAP_H: '0' }).passGapBaseH, 0);
  assert.equal(W.config({}).passGapBaseH, W.DEFAULTS.passGapBaseH);
  assert.throws(() => W.config({ SWEEP_PASS_GAP_H: 'abc' }), /SWEEP_PASS_GAP_H/);
  assert.throws(() => W.config({ SWEEP_PASS_GAP_H: '-1' }), /SWEEP_PASS_GAP_H/);
});

test('BRO-8856: pass gap 0 never zeroes the per-review backoff', () => {
  assert.equal(W.backoffBaseH(0), W.DEFAULTS.passGapBaseH);
  assert.equal(W.backoffBaseH(3), 3);
});

test('SWEEP_NO_WAIT=1 (BRO-9097 one-off batch): shards ignore per-review waits; default keeps them', () => {
  const base = { slice: { serp: 750, bd: 75 }, parentPid: 1, budgetMin: 60, backoffBaseH: 12, acceptMax: 400, n: 4 };
  const e = W.shardEnv({ ...base, noWait: W.config({ SWEEP_NO_WAIT: '1' }).noWait });
  assert.equal(e.GAP_URL_FIND_COOLDOWN_H, '0');
  assert.equal(e.GAP_NON_EVIDENCE_COOLDOWN_MIN, '0');
  assert.ok(Number(e.GAP_BACKOFF_BASE_H) < 0.1);
  const d = W.shardEnv({ ...base, noWait: W.config({}).noWait });
  assert.equal(d.GAP_URL_FIND_COOLDOWN_H, '12');
  assert.equal(d.GAP_BACKOFF_BASE_H, '12');
  assert.equal(d.GAP_NON_EVIDENCE_COOLDOWN_MIN, undefined);
});

test('BRO-9097: a shard gets a proxy-lane SB credit budget above scraper.js\'s 250 default (the lanes went silent mid-run)', () => {
  const e = W.shardEnv({ slice: { serp: 750, bd: 75 }, parentPid: 1, budgetMin: 60, backoffBaseH: 12, acceptMax: 400, n: 4 });
  assert.ok(Number(e.SB_CREDIT_BUDGET) >= 2000, `SB_CREDIT_BUDGET=${e.SB_CREDIT_BUDGET}`);
});
