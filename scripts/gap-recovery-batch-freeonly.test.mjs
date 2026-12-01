// BRO-8628: a spent paid cap switches the batch to free-only rounds instead of stopping it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const B = require('./lib/gap-recovery-batch');
const T = require('./lib/gap-strategy-table');

const base = { failedPushes: 0, roundsDone: 1, rounds: 3, lastRoundWork: 5 };

test('spent paid cap no longer stops the batch', () => {
  assert.equal(B.stopDecision({ ...base, spend: { bd: 25, serp: 60 }, cap: { bd: 25, serp: 60 } }).stop, false);
  assert.equal(B.stopDecision({ ...base, spend: { bd: 0, serp: 0 }, cap: { bd: 0, serp: 0 } }).stop, false);
});
test('still stops on failed pushes, an idle round, and rounds complete', () => {
  const spend = { bd: 0, serp: 0 }; const cap = { bd: 0, serp: 0 };
  assert.equal(B.stopDecision({ ...base, spend, cap, failedPushes: 2 }).stop, true);
  assert.equal(B.stopDecision({ ...base, spend, cap, lastRoundWork: 0 }).stop, true);
  assert.equal(B.stopDecision({ ...base, spend, cap, roundsDone: 3 }).stop, true);
});
test('roundMode: free_only once any capped paid lane is spent, 0 cap counts as spent', () => {
  assert.equal(B.roundMode({ bd: 25, serp: 60 }, { bd: 0, serp: 0 }), 'paid');
  assert.equal(B.roundMode({ bd: 25, serp: 60 }, { bd: 25, serp: 0 }), 'free_only');
  assert.equal(B.roundMode({ bd: 25, serp: 60 }, { bd: 0, serp: 60 }), 'free_only');
  assert.equal(B.roundMode({ bd: 0, serp: 0 }, { bd: 0, serp: 0 }), 'free_only');
  assert.equal(B.roundMode({ bd: null, serp: null }, { bd: 999, serp: 999 }), 'paid');
});
test('freeOnlyArgs never allows a paid strategy and keeps other driver args', () => {
  const a = B.freeOnlyArgs(['--outlet=x', '--recent-only']);
  assert.ok(a.includes('--outlet=x') && a.includes('--recent-only'));
  const st = a.find((x) => x.startsWith('--strategy=')).slice(11).split(',');
  assert.deepEqual(st.sort(), [...B.FREE_ONLY_STRATEGIES].sort());
  for (const s of st) assert.ok(['F', 'B'].includes(T.STRATEGY_FLAGS[s].cost), s);
  assert.deepEqual(B.freeOnlyArgs(['--strategy=PAID_FETCH,REFETCH_FREE']).slice(-1), ['--strategy=REFETCH_FREE']);
  assert.equal(B.freeOnlyArgs(['--strategy=PAID_FETCH']), null);
});
test('driver strategy filter takes a comma list and excludes PAID_FETCH', () => {
  const sel = (only) => T.selectStrategy({ gapClass: 'URL_PAYWALLED', hasUrl: true, hasAdapter: false, only });
  const all = ['REFETCH_FREE', 'BROWSER_SESSION', 'ARCHIVE'];
  const r = sel(all.join(','));
  assert.ok(r.strategy === null || all.includes(r.strategy));
  assert.ok(![r.strategy, ...r.skipped.map((k) => k.strategy)].includes('PAID_FETCH'));
});
test('paidBudgetEnv never yields 0, even from an inherited 0', () => {
  assert.deepEqual(B.paidBudgetEnv({ bd: 0, serp: 0 }, 'free_only', { BD_REQ_BUDGET: '0' }), { BD_REQ_BUDGET: '1', SERP_QUERY_BUDGET: '1' });
  assert.deepEqual(B.paidBudgetEnv({ bd: 7, serp: null }, 'paid', {}), { BD_REQ_BUDGET: '7' });
  assert.deepEqual(B.paidBudgetEnv({ bd: null, serp: null }, 'paid', { BD_REQ_BUDGET: '0' }), { BD_REQ_BUDGET: '1' });
});
test('round row records mode', () => {
  assert.equal(B.buildRoundRow({ mode: 'free_only', batchId: 'b', round: 2, summary: null }).mode, 'free_only');
  assert.equal(B.buildRoundRow({ batchId: 'b', round: 1, summary: null }).mode, 'paid');
});
test('real dry-run: --bd-cap=0 --serp-cap=0 --rounds=2 runs free-only rounds, never passes 0 budget', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gapb-'));
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'gap-recovery-batch.js'), '--rounds=2', '--bd-cap=0', '--serp-cap=0', '--', '--dry-run', '--limit=3'], {
    env: { ...process.env, GAP_RECOVERY_STATE_DIR: dir, BD_REQ_BUDGET: '', SERP_QUERY_BUDGET: '' }, encoding: 'utf8', timeout: 300000,
  });
  const rows = fs.existsSync(path.join(dir, 'batch-rounds.jsonl')) ? fs.readFileSync(path.join(dir, 'batch-rounds.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  assert.ok(rows.length >= 1, r.stdout + r.stderr);
  assert.equal(rows[0].exit, 0, r.stdout + r.stderr);
  for (const row of rows) { assert.equal(row.mode, 'free_only'); assert.ok(!row.spend || (!row.spend.bd && !row.spend.serp)); }
  assert.doesNotMatch(r.stdout, /spend cap reached/);
});
