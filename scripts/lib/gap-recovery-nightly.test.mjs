// BRO-7171 Stage 3: nightly summary row, ACTION alerts, and the one owner
// digest line. Run: node --test scripts/lib/gap-recovery-nightly.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const N = require('./gap-recovery-nightly.js');

const NOW = Date.parse('2026-11-10T07:00:00Z');
const H = 3600e3;

test('planCounts: recent never needs a decision; historic with every try used up does; cooldown does not', () => {
  const c = N.planCounts([
    { recency: 'recent', strategy: null, skipped: [{ strategy: 'REFETCH_FREE', reason: 'abandoned' }] },
    { recency: 'recent', strategy: 'ARCHIVE', skipped: [] },
    { recency: 'historic', strategy: null, skipped: [{ strategy: 'REFETCH_FREE', reason: 'max_retries_reached' }, { strategy: 'ARCHIVE', reason: 'abandoned' }] },
    { recency: 'historic', strategy: null, skipped: [{ strategy: 'REFETCH_FREE', reason: 'abandoned' }, { strategy: 'ARCHIVE', reason: 'cooldown' }] },
    { recency: 'historic', strategy: null, skipped: [{ strategy: 'URL_REDISCOVER', reason: 'disabled' }] },
    { recency: 'historic', strategy: 'ARCHIVE', skipped: [] },
  ]);
  // BRO-8736: needsDecision = historic with nothing left at all (openDisposition given_up_historic):
  // the max_retries+abandoned row AND the row whose only route is switched off.
  assert.deepEqual({ openTotal: c.openTotal, openRecent: c.openRecent, needsDecision: c.needsDecision, excludedRecords: c.excludedRecords }, { openTotal: 6, openRecent: 2, needsDecision: 2, excludedRecords: 0 });
  assert.equal(c.openArchive, 2, 'the two whose next try is a saved copy (BRO-10359)');
});

test('pendingStuckCount: only a LATEST pending_push row older than 24h counts', () => {
  const rows = [
    { reviewKey: 'a/x.json', outcome: 'pending_push', ts: new Date(NOW - 30 * H).toISOString() },
    { reviewKey: 'b/x.json', outcome: 'pending_push', ts: new Date(NOW - 30 * H).toISOString() },
    { reviewKey: 'b/x.json', outcome: 'recovered', ts: new Date(NOW - 29 * H).toISOString() },
    { reviewKey: 'c/x.json', outcome: 'pending_push', ts: new Date(NOW - 2 * H).toISOString() },
  ];
  assert.equal(N.pendingStuckCount(rows, NOW), 1);
});

test('pendingStuckCount: a later read-only URL_FIND_PROBE row does not hide a stuck pending_push (BRO-7171)', () => {
  const rows = [
    { reviewKey: 'a/x.json', outcome: 'pending_push', strategy: 'URL_FIND', ts: new Date(NOW - 30 * H).toISOString() },
    { reviewKey: 'a/x.json', outcome: 'non_evidence', strategy: 'URL_FIND_PROBE', ts: new Date(NOW - 1 * H).toISOString() },
  ];
  assert.equal(N.pendingStuckCount(rows, NOW), 1);
});

test('auth streak: a night with no browser attempt carries the streak; success resets it', () => {
  assert.equal(N.nextAuthStreak({ authFailedStreak: 1 }, { authFailed: true, authOk: false }), 2);
  assert.equal(N.nextAuthStreak({ authFailedStreak: 1 }, { authFailed: false, authOk: false }), 1);
  assert.equal(N.nextAuthStreak({ authFailedStreak: 3 }, { authFailed: false, authOk: true }), 0);
  assert.equal(N.nextAuthStreak(null, { authFailed: true, authOk: false }), 1);
});

test('alerts: only ACTION conditions; one lost-login night is not an alert, two are', () => {
  assert.deepEqual(N.decideAlerts({ authFailedStreak: 1, authOutlets: ['thestage'] }), []);
  const keys = N.decideAlerts({ authFailedStreak: 2, authOutlets: ['thestage'], pendingStuck: 3, reopened: 1, ceilingHit: true, ceiling: 60 }).map((a) => a.key);
  assert.deepEqual(keys, ['browser_session_lost', 'pending_push_stuck', 'reconcile_reopened', 'ceiling_hit']);
  assert.deepEqual(N.decideAlerts({ pushFailed: true }).map((a) => a.key), ['pending_push_stuck']);
});

test('buildNightlyRow: streak builds across nights and raises browser_session_lost on night 2', () => {
  const summary = { attempted: 10, accepted: 4, landed: 4, authFailedOutlets: ['thestage'], authOkOutlets: [] };
  const counts = { openTotal: 100, openRecent: 40, needsDecision: 2 };
  const n1 = N.buildNightlyRow({ runId: 'r1', status: 'ran', summary, counts, prevRows: [], ceiling: 60, nowMs: NOW - 24 * H });
  assert.equal(n1.authFailedStreak, 1);
  assert.deepEqual(n1.alerts, []);
  const n2 = N.buildNightlyRow({ runId: 'r2', status: 'ran', summary, counts, prevRows: [n1], ceiling: 60, nowMs: NOW });
  assert.equal(n2.authFailedStreak, 2);
  assert.deepEqual(n2.alerts.map((a) => a.key), ['browser_session_lost']);
  const dry = N.buildNightlyRow({ runId: 'd', status: 'dry_run', summary: { pushFailed: true }, counts, prevRows: [n2], ceiling: 60, nowMs: NOW });
  assert.deepEqual(dry.alerts, []);
});

test('auth streak is per site and counts failed nights; push failure is not also run_failed', () => {
  const counts = { openTotal: 1, openRecent: 1, needsDecision: 0 };
  const a = { attempted: 1, landed: 1, authFailedOutlets: ['thestage'], authOkOutlets: [] };
  const b = { attempted: 1, landed: 1, authFailedOutlets: ['nyt'], authOkOutlets: [] };
  const n1 = N.buildNightlyRow({ runId: '1', status: 'ran', summary: a, counts, ceiling: 60, nowMs: NOW - 48 * H });
  const n2 = N.buildNightlyRow({ runId: '2', status: 'ran', summary: b, counts, prevRows: [n1], ceiling: 60, nowMs: NOW - 24 * H });
  assert.equal(n2.authFailedStreak, 1, 'A then B is not a 2-night streak');
  assert.deepEqual(n2.alerts, []);
  // night 2 failed overall but still counts toward the streak
  const f2 = N.buildNightlyRow({ runId: '2', status: 'failed', summary: a, counts, prevRows: [n1], ceiling: 60, nowMs: NOW - 24 * H, driverExit: 1 });
  const busy = N.buildNightlyRow({ runId: 'b', status: 'busy', summary: null, counts: null, prevRows: [n1, f2], ceiling: 60, nowMs: NOW - 12 * H });
  assert.deepEqual(busy.authFailedStreaks, { thestage: 2 }, 'busy night carries streaks');
  const n3 = N.buildNightlyRow({ runId: '3', status: 'ran', summary: a, counts, prevRows: [n1, f2, busy], ceiling: 60, nowMs: NOW });
  assert.equal(n3.authFailedStreak, 3);
  assert.deepEqual(n3.authFailedOutlets, ['thestage']);
  const pf = N.buildNightlyRow({ runId: 'p', status: 'failed', summary: { pushFailed: true, error: 'git push: remote rejected' }, counts, ceiling: 60, nowMs: NOW, driverExit: 1 });
  assert.deepEqual(pf.alerts.map((x) => x.key), ['pending_push_stuck']);
});

test('renderDigestLine: one aggregated plain-English line with change vs the night before', () => {
  const r1 = { ts: new Date(NOW - 30 * H).toISOString(), status: 'ran', openRecent: 1800, recovered: 5, needsDecision: 0, alerts: [] };
  const r2 = { ts: new Date(NOW - 6 * H).toISOString(), status: 'ran', openRecent: 1782, recovered: 18, needsDecision: 3, alerts: [] };
  const line = N.renderDigestLine([r1, r2], NOW);
  assert.equal(line, 'Review texts: 1,782 reviews of recent shows still lack their full text (18 fewer than the night before); 18 recovered last night; 3 older ones have run out of automatic options and are no longer retried (closed nightly once the evidence rule is met).');
  assert.doesNotMatch(line, /BRO-|\.json|thestage|REFETCH/);
});

test('renderDigestLine: alerts appended; stale, disabled, never-ran and dry-run-only cases', () => {
  const alertRow = { ts: new Date(NOW - 6 * H).toISOString(), status: 'ran', openRecent: 10, recovered: 0, needsDecision: 0, alerts: [{ key: 'ceiling_hit', text: 'the nightly limit of 60 recovered reviews was reached, so more are waiting for the next night' }] };
  assert.match(N.renderDigestLine([alertRow], NOW), /Needs attention: the nightly limit of 60/);
  assert.match(N.renderDigestLine([{ ...alertRow, ts: new Date(NOW - 48 * H).toISOString() }], NOW), /did not run last night \(last ran 2026-11-08\)/);
  assert.equal(N.renderDigestLine([{ ts: new Date(NOW - H).toISOString(), status: 'disabled' }], NOW), 'Review texts: the nightly recovery is switched off.');
  assert.equal(N.renderDigestLine([], NOW), null);
  assert.equal(N.renderDigestLine([{ ts: new Date(NOW - H).toISOString(), status: 'dry_run', openRecent: 1 }], NOW), null);
});

test('readNightlyRows: orders by ts (union merge appends out of order) and skips torn lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr-nightly-'));
  const f = path.join(dir, 'n.jsonl');
  fs.writeFileSync(f, `${JSON.stringify({ ts: '2026-11-10T00:00:00Z', status: 'ran', n: 2 })}\n{torn\n${JSON.stringify({ ts: '2026-11-09T00:00:00Z', status: 'ran', n: 1 })}\n`);
  assert.deepEqual(N.readNightlyRows(f).map((r) => r.n), [1, 2]);
  N.appendNightlyRow({ ts: '2026-11-11T00:00:00Z', status: 'ran', n: 3 }, f);
  assert.deepEqual(N.readNightlyRows(f).map((r) => r.n), [1, 2, 3]);
});

test('nightlyCeiling: env override, conservative default 60', () => {
  assert.equal(N.nightlyCeiling({}), 60);
  assert.equal(N.nightlyCeiling({ GAP_RECOVERY_NIGHTLY_CEILING: '25' }), 25);
  assert.equal(N.nightlyCeiling({ GAP_RECOVERY_NIGHTLY_CEILING: 'lots' }), 60);
});

test('digest: an unanswered owner batch is named by count and file, never by ids (Stage 4)', () => {
  const counts = { openTotal: 100, openRecent: 40, needsDecision: 800 };
  const ownerBatch = { date: '2026-11-09', count: 805, file: '/Users/x/Documents/claude-outputs/gap-recovery-owner-batch-2026-11-09.md' };
  const row = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: { landed: 3 }, counts, prevRows: [], ceiling: 60, nowMs: NOW, ownerBatch });
  assert.deepEqual(row.ownerBatchPending, { count: 805, date: '2026-11-09', file: 'gap-recovery-owner-batch-2026-11-09.md' });
  const line = N.renderDigestLine([row], NOW);
  assert.match(line, /805 older ones are waiting for your yes or no \(gap-recovery-owner-batch-2026-11-09\.md in your claude-outputs folder\)/);
  assert.doesNotMatch(line, /\/Users\//);
  const none = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: { landed: 3 }, counts, prevRows: [], ceiling: 60, nowMs: NOW });
  assert.equal(none.ownerBatchPending, null);
  assert.match(N.renderDigestLine([none], NOW), /800 older ones have run out of automatic options/);
});

// The digest loads gap-recovery-nightly and must stay on node built-ins, so the
// nightly keeps its own copy of the inert-strategy set: it must match the ledger's.
test('nightly INERT_STRATEGIES matches the ledger set (copy kept off the digest import graph)', () => {
  const L = require('./gap-recovery-ledger.js');
  assert.deepEqual([...N.INERT_STRATEGIES].sort(), [...L.INERT_STRATEGIES].sort());
});

test('buildNightlyRow: superseded reopens are recorded but raise no "lost the recovered text" alert (BRO-7171)', () => {
  const summary = { attempted: 1, accepted: 0, landed: 0, byStrategy: {} };
  const counts = { openTotal: 1, openRecent: 0, needsDecision: 0 };
  const all = N.buildNightlyRow({ runId: 'r', status: 'ran', summary, counts, reopened: 6, superseded: 6, prevRows: [], ceiling: 60, nowMs: NOW });
  assert.equal(all.reopened, 6);
  assert.equal(all.superseded, 6);
  assert.equal(all.alerts.some((a) => a.key === 'reconcile_reopened'), false);
  const some = N.buildNightlyRow({ runId: 'r', status: 'ran', summary, counts, reopened: 6, superseded: 4, prevRows: [], ceiling: 60, nowMs: NOW });
  const a = some.alerts.find((x) => x.key === 'reconcile_reopened');
  assert.ok(a && /^2 reviews/.test(a.text), JSON.stringify(some.alerts));
});

test('buildNightlyRow: reopens of recovered files removed on purpose raise no "lost" alert (BRO-8841)', () => {
  const summary = { attempted: 1, accepted: 0, landed: 0, byStrategy: {} };
  const counts = { openTotal: 1, openRecent: 0, needsDecision: 0 };
  // 2026-12-06: 1 real loss (shorter refetch) + 2 wrong-production files deleted by cleanup.
  const r = N.buildNightlyRow({ runId: 'r', status: 'ran', summary, counts, reopened: 3, superseded: 0, removed: 2, prevRows: [], ceiling: 60, nowMs: NOW });
  assert.equal(r.removed, 2);
  const a = r.alerts.find((x) => x.key === 'reconcile_reopened');
  assert.ok(a && /^1 review marked/.test(a.text), JSON.stringify(r.alerts));
});

test('markRemovedReopens: only a deletion committed on origin/main is relabelled (BRO-8841)', () => {
  const L = require('./gap-recovery-ledger.js');
  const reopen = [
    { reviewKey: 'a/gone.json', reason: 'recovered_file_unreadable' },
    { reviewKey: 'a/corrupt.json', reason: 'recovered_file_unreadable' },
    { reviewKey: 'a/short.json', reason: 'recovered_text_lost' },
  ];
  L.markRemovedReopens(reopen, (k) => k === 'a/gone.json');
  assert.deepEqual(reopen.map((r) => r.reason), [L.REMOVED_REASON, 'recovered_file_unreadable', 'recovered_text_lost']);
  // No evidence (git failed, shallow clone): stays a loss.
  const r2 = [{ reviewKey: 'a/gone.json', reason: 'recovered_file_unreadable' }];
  L.markRemovedReopens(r2, () => { throw new Error('git log failed'); });
  assert.equal(r2[0].reason, 'recovered_file_unreadable');
});

test('planCounts: a historic review blocked by superseded_at_url reaches a decision (BRO-7171)', () => {
  const c = N.planCounts([
    { recency: 'historic', strategy: null, skipped: [{ strategy: 'REFETCH_FREE', reason: 'superseded_at_url' }, { strategy: 'ARCHIVE', reason: 'superseded_at_url' }] },
  ]);
  assert.deepEqual({ openTotal: c.openTotal, openRecent: c.openRecent, needsDecision: c.needsDecision, excludedRecords: c.excludedRecords }, { openTotal: 1, openRecent: 0, needsDecision: 1, excludedRecords: 0 });
});

// BRO-7942: excluded_record rows (wrongShow/wrongProduction) are not recoverable gaps.
test('planCounts: excluded_record rows leave openTotal and are reported apart', () => {
  const c = N.planCounts([
    { recency: 'recent', strategy: 'REFETCH_FREE', skipped: [] },
    { recency: 'recent', strategy: null, skipped: [{ strategy: 'ANY', reason: 'excluded_record' }] },
    { recency: 'historic', strategy: null, skipped: [{ strategy: 'ANY', reason: 'excluded_record' }] },
  ]);
  assert.deepEqual({ openTotal: c.openTotal, openRecent: c.openRecent, needsDecision: c.needsDecision, excludedRecords: c.excludedRecords }, { openTotal: 1, openRecent: 1, needsDecision: 0, excludedRecords: 2 });
});

test('nightly row: recovered counts only tier-improving landings', () => {
  const row = N.buildNightlyRow({ runId: 'r', status: 'ok', summary: { landed: 5, landedImproved: 2, accepted: 5, attempted: 9 }, counts: { openTotal: 1, openRecent: 1, needsDecision: 0, excludedRecords: 3 } });
  assert.equal(row.recovered, 2);
  assert.equal(row.landedNoTierGain, 3);
  assert.equal(row.excludedRecords, 3);
});

// BRO-7944: missed-run alarm, zero-yield strategies, time-budget alert.
test('missedRunAlert: no non-dry row in 26h alerts; fresh row, dry-run-only and never-ran do not', () => {
  const ran = (h) => ({ ts: new Date(NOW - h * H).toISOString(), status: 'ran' });
  assert.equal(N.missedRunAlert([ran(6)], NOW), null);
  assert.equal(N.missedRunAlert([ran(25.9)], NOW), null);
  const a = N.missedRunAlert([ran(27)], NOW);
  assert.equal(a.key, 'missed_run');
  assert.match(a.text, /26 hours/);
  // a dry run does not count as the nightly row
  assert.equal(N.missedRunAlert([ran(30), { ts: new Date(NOW - H).toISOString(), status: 'dry_run' }], NOW).key, 'missed_run');
  assert.equal(N.missedRunAlert([], NOW), null);
  // disabled/busy rows ARE nightly rows (the job ran)
  assert.equal(N.missedRunAlert([{ ts: new Date(NOW - H).toISOString(), status: 'busy' }], NOW), null);
});

test('renderDigestLine: a missed night carries the missed_run alert in "Needs attention"', () => {
  const line = N.renderDigestLine([{ ts: new Date(NOW - 30 * H).toISOString(), status: 'ran', openRecent: 1 }], NOW);
  assert.match(line, /did not run last night/);
  assert.match(line, /Needs attention: no nightly recovery run was recorded/);
});

test('zeroYieldStrategies: attempted on 3 ran nights with 0 accepted each; neutral when not attempted; broken by an accept', () => {
  const night = (by) => ({ status: 'ran', ts: 'x', byStrategy: by });
  const z = { attempted: 5, accepted: 0 };
  const prev = [night({ ARCHIVE: z }), night({ ARCHIVE: z, URL_FIND: z }), night({ ARCHIVE: z })];
  assert.deepEqual(N.zeroYieldStrategies(prev, { ARCHIVE: z, URL_FIND: z }), ['ARCHIVE']);
  assert.deepEqual(N.zeroYieldStrategies(prev.slice(1), { ARCHIVE: z }), ['ARCHIVE']);
  assert.deepEqual(N.zeroYieldStrategies(prev.slice(2), { ARCHIVE: z }), []);
  assert.deepEqual(N.zeroYieldStrategies([...prev.slice(0, 2), night({ ARCHIVE: { attempted: 4, accepted: 1 } })], { ARCHIVE: z }), []);
  assert.deepEqual(N.zeroYieldStrategies(prev, { ARCHIVE: { attempted: 3, accepted: 1 } }), []);
  assert.deepEqual(N.zeroYieldStrategies(prev, { ARCHIVE: { attempted: 0, accepted: 0 } }), []);
});

test('buildNightlyRow: time-budget stop and a 3-night 0% strategy become alerts', () => {
  const z = { attempted: 5, accepted: 0, outcomes: {} };
  const prevRows = [1, 2].map((i) => ({ status: 'ran', ts: new Date(NOW - i * 24 * H).toISOString(), byStrategy: { URL_REDISCOVER: z } }));
  const row = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: { attempted: 5, accepted: 0, byStrategy: { URL_REDISCOVER: z }, timeBudgetHit: true }, prevRows, ceiling: 60, nowMs: NOW });
  const keys = row.alerts.map((a) => a.key);
  assert.ok(keys.includes('time_budget_hit'));
  assert.ok(keys.includes('strategy_zero_yield'));
  assert.deepEqual(row.zeroYieldStrategies, ['URL_REDISCOVER']);
  assert.equal(row.timeBudgetHit, true);
  assert.match(N.renderDigestLine([row], NOW), /time budget/);
});

// BRO-8000: a URL_FIND method failing most of its runs raises an alert.
test('buildNightlyRow: url_find_method_failing alert when a method errors on >50% of the day\'s runs', async () => {
  const { createRequire } = await import('node:module');
  const N = createRequire(import.meta.url)('./gap-recovery-nightly.js');
  const nowMs = Date.parse('2026-11-21T12:00:00Z');
  const ledgerRows = [0, 1, 2, 3, 4, 5].map((i) => ({ strategy: 'URL_FIND', ts: `2026-11-21T0${i}:00:00Z`, detail: { methods: { WAYBACK_CDX: 'archive_auth_required' }, methodErrors: { WAYBACK_CDX: 'archive_auth_required' } } }));
  const row = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: { attempted: 6 }, counts: null, ledgerRows, nowMs });
  assert.ok(row.alerts.some((a) => a.key === 'url_find_method_failing' && /WAYBACK_CDX/.test(a.text)));
  const ok = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: { attempted: 6 }, counts: null, ledgerRows: [], nowMs });
  assert.ok(!ok.alerts.some((a) => a.key === 'url_find_method_failing'));
});

test('planCounts: openActionable leaves out parked rows, which are counted by reason (BRO-8529)', () => {
  const c = N.planCounts([
    { recency: 'recent', strategy: 'URL_FIND', skipped: [] },
    { recency: 'recent', strategy: null, skipped: [{ strategy: 'URL_FIND', reason: 'url_find_exhausted' }] },
    { recency: 'historic', strategy: null, skipped: [{ strategy: 'ARCHIVE', reason: 'cooldown' }] },
    { recency: 'historic', strategy: null, gapClass: 'FALSE_TRUNCATION_SUSPECT', skipped: [] },
    { recency: 'historic', strategy: null, skipped: [{ strategy: 'ANY', reason: 'excluded_record' }] },
  ]);
  assert.equal(c.openTotal, 4);
  assert.equal(c.openActionable, 2);
  assert.deepEqual(c.parked, { recheck_recent: 1, probably_complete: 1, excluded: 1 });
});

// BRO-9283: Dec 10-13 the nightly said "the Mac's thetimes login has failed 4 nights" while renew-cookies.js saw it
// logged in (its in-profile probe read the paywalled review); the nightly's own probe was reading an interstitial.
test('a login the cookie keeper saw working is a broken recovery probe (agent alert), not a lost login', () => {
  const summary = { attempted: 10, accepted: 4, landed: 4, authFailedOutlets: ['thetimes', 'thestage'], authOkOutlets: [] };
  const counts = { openTotal: 100, openRecent: 40, needsDecision: 2 };
  const renewState = {
    thetimes: { lastSuccessAt: new Date(NOW - 2 * H).toISOString(), needsHuman: null },
    thestage: { lastSuccessAt: new Date(NOW - 5 * 24 * H).toISOString(), needsHuman: null }, // stale: no evidence
  };
  const n1 = N.buildNightlyRow({ renewState, runId: 'r1', status: 'ran', summary, counts, prevRows: [], ceiling: 60, nowMs: NOW - 24 * H });
  const n2 = N.buildNightlyRow({ renewState, runId: 'r2', status: 'ran', summary, counts, prevRows: [n1], ceiling: 60, nowMs: NOW });
  const lost = n2.alerts.find((a) => a.key === 'browser_session_lost');
  const dis = n2.alerts.find((a) => a.key === 'browser_probe_disagrees');
  assert.ok(lost && /thestage/.test(lost.text) && !/thetimes/.test(lost.text), JSON.stringify(n2.alerts));
  assert.ok(dis && /thetimes/.test(dis.text) && !/thestage/.test(dis.text));
  assert.deepEqual(N.renewOkOutlets({ a: { lastSuccessAt: new Date(NOW).toISOString(), needsHuman: { at: 'x' } } }, NOW), []);
  assert.deepEqual(N.renewOkOutlets(null, NOW), []);
});

test('owner-hands alerts reach the owner block; agent alerts do not', () => {
  const ts = new Date(NOW - 2 * H).toISOString();
  assert.equal(N.ownerAlertLine({ ts, alerts: [{ key: 'browser_probe_disagrees', text: 'x' }, { key: 'time_budget_hit', text: 'y' }] }, NOW), null);
  const lost = [{ key: 'browser_session_lost', text: "the Mac's thestage login has failed 2 nights in a row" }];
  const line = N.ownerAlertLine({ ts, alerts: lost }, NOW);
  assert.match(line, /^Needs you: The Mac's thestage login has failed 2 nights in a row\.$/);
  assert.equal(N.ownerAlertLine({ ts: new Date(NOW - 3 * 24 * H).toISOString(), alerts: lost }, NOW), null, 'stale row never repeats the ask');
  assert.equal(N.ownerAlertLine(null, NOW), null);
});

test('send-morning-digest puts ownerAlertLine into the owner top block (overnightLine)', () => {
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'send-morning-digest.js'), 'utf8');
  assert.match(src, /const ownerAsk = N\.ownerAlertLine\(lastRow\);\s*\n\s*if \(ownerAsk\) overnightLine =/);
});

// BRO-9244: the nightly row must carry archive_unavailable subtypes so the
// "busy" (rate_limited) share is measurable from the published ledger.
test('archiveUnavailableSubtype reads the subtype, null for other reasons', () => {
  assert.equal(N.archiveUnavailableSubtype('archive_unavailable: rate_limited: web.archive.org'), 'rate_limited');
  assert.equal(N.archiveUnavailableSubtype('archive_unavailable: archive_auth_required: Internet Archive login'), 'archive_auth_required');
  assert.equal(N.archiveUnavailableSubtype('archive_unavailable: CDX HTTP 403'), 'cdx_http_403');
  assert.equal(N.archiveUnavailableSubtype('archive_unavailable'), 'unknown');
  assert.equal(N.archiveUnavailableSubtype('archive_empty'), null);
  assert.equal(N.archiveUnavailableSubtype(undefined), null);
});

test('bumpStrategyOutcome keeps outcome keys and adds ARCHIVE unavailableReasons', () => {
  const bs = {};
  N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'no_evidence', reason: 'archive_empty' });
  assert.deepEqual(bs.ARCHIVE.unavailableReasons, {}, 'present (empty) even with no unavailable attempt');
  for (let i = 0; i < 3; i++) N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'non_evidence', reason: 'archive_unavailable: rate_limited: web.archive.org' });
  N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'non_evidence', reason: 'archive_unavailable: archive_auth_required: x' });
  N.bumpStrategyOutcome(bs, 'REFETCH_FREE', { outcome: 'non_evidence', reason: 'soft_404' });
  assert.equal(bs.ARCHIVE.attempted, 5);
  assert.deepEqual(bs.ARCHIVE.outcomes, { 'no_evidence:archive_empty': 1, 'non_evidence:archive_unavailable': 4 });
  assert.deepEqual(bs.ARCHIVE.unavailableReasons, { rate_limited: 3, archive_auth_required: 1 });
  assert.equal(bs.REFETCH_FREE.unavailableReasons, undefined);
  assert.deepEqual(N.archiveBusyShare({ byStrategy: bs }), { attempted: 5, busy: 3, share: 0.6 });
});

test('archiveBusyShare is null (not measurable) on rows before the field', () => {
  assert.equal(N.archiveBusyShare({ byStrategy: { ARCHIVE: { attempted: 60, outcomes: { 'non_evidence:archive_unavailable': 30 } } } }), null);
  assert.equal(N.archiveBusyShare({ byStrategy: {} }), null);
  assert.equal(N.archiveBusyShare(null), null);
});

test('buildNightlyRow passes unavailableReasons through to the published row', () => {
  const bs = {};
  N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'non_evidence', reason: 'archive_unavailable: rate_limited: web.archive.org' });
  const row = N.buildNightlyRow({ runId: 'nightly-2026-12-15T0630-1', status: 'ran', summary: { attempted: 1, accepted: 0, landed: 0, byStrategy: bs }, counts: {}, nowMs: NOW });
  assert.deepEqual(JSON.parse(JSON.stringify(row)).byStrategy.ARCHIVE.unavailableReasons, { rate_limited: 1 });
});

test('archiveBusyShare counts archive 429/503 as busy, not 403/404', () => {
  const bs = {};
  const add = (reason, n) => { for (let i = 0; i < n; i++) N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'non_evidence', reason }); };
  add('archive_unavailable: rate_limited: web.archive.org', 2);
  add('archive_unavailable: CDX HTTP 429', 3);
  add('archive_unavailable: HTTP 503', 1);
  add('archive_unavailable: CDX HTTP 403', 4);
  add('archive_unavailable: HTTP 404', 10);
  assert.deepEqual(N.archiveBusyShare({ byStrategy: bs }), { attempted: 20, busy: 6, share: 0.3 });
});

test('unavailableReasons folds keys past the cap into other', () => {
  const bs = {};
  for (let i = 0; i < 25; i++) N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'non_evidence', reason: `archive_unavailable: weird error ${i}` });
  N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'non_evidence', reason: 'archive_unavailable: weird error 3' });
  const keys = Object.keys(bs.ARCHIVE.unavailableReasons);
  assert.equal(keys.length, 21);
  assert.equal(bs.ARCHIVE.unavailableReasons.other, 5);
  assert.equal(bs.ARCHIVE.unavailableReasons.weird_error_3, 2);
});

test('busy keys are never folded into other, and prototype names are plain keys', () => {
  const bs = {};
  for (let i = 0; i < 25; i++) N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'non_evidence', reason: `archive_unavailable: weird error ${i}` });
  for (let i = 0; i < 8; i++) N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'non_evidence', reason: 'archive_unavailable: rate_limited: web.archive.org' });
  N.bumpStrategyOutcome(bs, 'ARCHIVE', { outcome: 'non_evidence', reason: 'archive_unavailable: CDX HTTP 429' });
  assert.equal(bs.ARCHIVE.unavailableReasons.rate_limited, 8);
  assert.equal(bs.ARCHIVE.unavailableReasons.cdx_http_429, 1);
  assert.equal(N.archiveBusyShare({ byStrategy: bs }).busy, 9);
  const b2 = {};
  N.bumpStrategyOutcome(b2, 'ARCHIVE', { outcome: 'non_evidence', reason: 'archive_unavailable: constructor' });
  assert.equal(b2.ARCHIVE.unavailableReasons.constructor, 1);
});

test('BRO-9663: alert texts never embed an email address (public-repo PII lint)', () => {
  const alerts = N.decideAlerts({ archiveBlocked: true, runFailed: true, runError: 'x', pushFailed: true, reopened: 1, timeBudgetHit: true });
  assert.ok(alerts.some((a) => a.key === 'archive_blocked'));
  for (const a of alerts) assert.doesNotMatch(a.text, /[\w.+-]+@[\w-]+\.[\w.]+/, a.key);
});

// BRO-10359: 3,214 reviews arrived in a week while the one 90-minute run recovered 1,170 and hit its time budget nightly.
const night = (o = {}) => ({ status: 'ran', openLive: 3788, openWaiting: 585, timeBudgetHit: true, ceilingHit: false, ...o });
const decide = (row, o = {}) => N.catchUpDecision({ row, round: 0, localMinute: 185, env: {}, ...o });

test('a night that ran out of time with untried reviews left runs again, a finished one does not', () => {
  assert.equal(decide(night()).run, true, '2026-12-30');
  assert.equal(decide(night({ timeBudgetHit: false, ceilingHit: true })).run, true, '2026-12-27: stopped by the ceiling');
  assert.equal(decide(night({ timeBudgetHit: false })).run, false, 'the whole plan was tried');
  assert.equal(decide(night({ openLive: 700 })).run, false, 'only 115 left to try');
  assert.equal(decide(night({ openWaiting: null })).run, false, 'nothing measured');
  for (const bad of [{ status: 'failed' }, { status: 'busy' }, { killSwitchStop: true }, { pushFailed: true }]) assert.equal(decide(night(bad)).run, false, JSON.stringify(bad));
  assert.equal(N.catchUpDecision({ row: null, localMinute: 185 }).run, false);
});

test('catch-up rounds are bounded: three a night, night hours only, and switchable off', () => {
  assert.equal(decide(night(), { round: 1 }).run, true);
  assert.equal(decide(night(), { round: N.CATCHUP_ROUNDS_MAX }).run, false);
  assert.equal(decide(night(), { localMinute: 14 * 60 }).run, false, 'a manual run in the afternoon');
  assert.equal(decide(night(), { localMinute: 6 * 60 }).run, false, 'would run into the morning');
  assert.equal(decide(night(), { env: { GAP_NIGHTLY_CATCHUP: '0' } }).run, false);
});

test('a catch-up round spends no search or paid fetch: a budget of 0 would mean no cap at all', () => {
  const env = N.catchUpEnv({ BD_REQ_BUDGET: '25', SERP_QUERY_BUDGET: '500', GAP_URL_FIND_MAX_PER_RUN: '300', KEEP: 'x' }, 1);
  assert.equal(require('./brightdata-caps.js').resolvePerRunBudget(env), 1);
  assert.deepEqual(require('./serp-query-cap.js').serpQueryBudgetAllows(1, env.SERP_QUERY_BUDGET), { allowed: false, budget: 1 });
  assert.deepEqual([env.GAP_RECOVERY_DISABLE_PAID, env.GAP_URL_FIND_MAX_PER_RUN, env.GAP_URL_FIND_FREE_MAX_PER_RUN, env.GAP_URL_FIND_SERP_MAX, env.KEEP], ['1', '0', '0', '0', 'x']);
  assert.equal(require('./gap-nightly-health.js').decideTrigger({ env: { ...env, XPC_SERVICE_NAME: 'com.broadwayscore.gap-recovery-nightly' }, startMs: Date.parse('2026-12-31T08:30:00Z'), tz: 'America/New_York' }), 'manual', 'never read as the scheduled run');
});

test('every reader sees one row a night: rounds are added to the run they follow', () => {
  const row = (ts, runId, o = {}) => ({ ts: `2026-12-${ts}:00Z`, runId, status: 'ran', recovered: 0, attempted: 10, openRecent: 700, byStrategy: { REFETCH_FREE: { attempted: 10, accepted: 0 } }, alerts: [], ...o });
  const night = row('30T08:00', 'b', { trigger: 'scheduled', recovered: 165, openLive: 3788, timeBudgetHit: true, alerts: [{ key: 'time_budget_hit', text: 'x' }, { key: 'archive_blocked', text: 'y' }] });
  const one = row('30T09:20', 'c', { trigger: 'manual', recovered: 140, openLive: 3500, openRecent: 650, timeBudgetHit: false, catchup: 1, catchupOf: 'b' });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fold-')), 'n.jsonl');
  const read = (rows) => { fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n')); return N.readNightlyRows(file); };
  const got = read([row('29T08:00', 'a', { trigger: 'scheduled', recovered: 90, openRecent: 710 }), night, one, one, row('30T10:30', 'd', { recovered: 60, openLive: 3400, openRecent: 640, catchup: 2, catchupOf: 'b' }), row('30T11:30', 'e', { status: 'failed', openLive: 1, catchupOf: 'b' })]);
  assert.deepEqual(got.map((r) => r.runId), ['a', 'b']);
  assert.deepEqual([got[1].recovered, got[1].attempted, got[1].openLive, got[1].timeBudgetHit, got[1].trigger, got[1].catchupRounds, got[1].byStrategy.REFETCH_FREE.attempted], [365, 30, 3400, false, 'scheduled', 2, 30]);
  assert.deepEqual(got[1].alerts.map((a) => a.key), ['archive_blocked']);
  assert.match(N.renderDigestLine(got, Date.parse('2026-12-30T13:00:00Z')), /640 .*\(70 fewer than the night before\); 365 recovered last night/);
  assert.deepEqual(read([one]), [], 'a round without its night is not a night');
});

test('a round while a show has just opened is short, so its subscriber reviews do not wait', () => {
  assert.equal(N.catchUpEnv({}, 1).TIME_BUDGET_MIN, '45');
  assert.equal(N.catchUpEnv({}, 1, { night: 'n', justOpened: true }).TIME_BUDGET_MIN, '15');
  assert.equal(N.catchUpEnv({}, 1, { night: 'n' }).GAP_NIGHTLY_NIGHT, 'n');
});

test('a round keeps the alerts of its night, re-judges "not shrinking" on the new count, and counts as one night for a login', () => {
  const day = (d, o = {}) => ({ ts: `2026-12-${d}T08:00:00Z`, runId: `n${d}`, status: 'ran', trigger: 'scheduled', recovered: 50, attempted: 60, accepted: 50, openTotal: 5000, openLive: 4000, openRecent: 700, byStrategy: {}, alerts: [], ...o });
  const stuck = { key: 'backlog_not_shrinking', text: 'old count' };
  const nights = ['24', '25', '26', '27', '28', '29'].map((d) => day(d));
  const tonight = day('30', { alerts: [stuck, { key: 'plist_drift', text: 'p' }] });
  const round = (left) => day('30', { ts: '2026-12-30T09:30:00Z', runId: 'r1', trigger: 'manual', catchup: 1, catchupOf: 'n30', openLive: left });
  assert.deepEqual(N.foldCatchUps([...nights, tonight, round(3000)]).at(-1).alerts.map((a) => a.key), ['plist_drift']);
  const still = N.foldCatchUps([...nights, tonight, round(3990)]).at(-1).alerts;
  assert.deepEqual(still.map((a) => a.key), ['plist_drift', 'backlog_not_shrinking']);
  assert.match(still[1].text, /3,990/);
  assert.equal(N.foldCatchUps([...nights, tonight, round(3990)]).length, 7);
});

test('the plan a round leaves behind has the paid route open again', () => {
  const env = N.catchUpEnv({}, 1);
  assert.equal(env.GAP_RECOVERY_DISABLE_PAID, '1');
  assert.notEqual(N.planEnv(env).GAP_RECOVERY_DISABLE_PAID, '1');
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'gap-recovery-nightly.js'), 'utf8');
  assert.match(src, /'--dry-run', `--json=\$\{planPath\}`\], N\.planEnv\(env\)/);
});

test('a catch-up round never sets the pace of the paid queue: it runs with paid fetching off (Dec 31 2026 read 54 days)', () => {
  const f = (name, daysToEmpty, size, ok) => ({ name, ok, verdict: ok ? 'ok' : 'slow', size, daysToEmpty });
  const night = { ts: '2026-12-31T08:04:44Z', runId: 'n', status: 'ran', backlogForecast: [f('gap-recovery-open', null, 3648, false), f('paid-fetch-queue', 1.6, 54, true)] };
  const round = { ts: '2026-12-31T09:00:31Z', runId: 'r', status: 'ran', catchupOf: 'n', backlogForecast: [f('gap-recovery-open', null, 3638, false), f('paid-fetch-queue', 54, 54, false), f('sweep-serp-budget', null, null, true)] };
  const [one] = N.foldCatchUps([night, round]);
  assert.deepEqual(one.backlogForecast.map((x) => [x.name, x.size, x.daysToEmpty]), [['gap-recovery-open', 3638, null], ['paid-fetch-queue', 54, 1.6], ['sweep-serp-budget', null, null]]);
  const grown = { ...round, backlogForecast: [f('paid-fetch-queue', 90, 90, false)] };
  assert.deepEqual(N.foldCatchUps([night, grown])[0].backlogForecast[0], grown.backlogForecast[0], 'a queue that grew since is never hidden behind the night');
  assert.equal(N.foldCatchUps([{ ...night, backlogForecast: undefined }, round])[0].backlogForecast.length, 3, 'a night without a forecast takes the round\'s');
});
