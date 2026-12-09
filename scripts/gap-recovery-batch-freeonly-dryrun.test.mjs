// LIVE-DATA-LANE: real dry-run over the live gap ledger and shows.json (BRO-8628 acceptance run); runs in the drift lane, not the blocking batch.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HAVE_DATA = [path.join(os.homedir(), 'broadway-review-texts'), path.join(import.meta.dirname, '..', 'data', 'review-texts')].some((d) => fs.existsSync(d) && fs.readdirSync(d).length > 0);
test('real dry-run: --bd-cap=0 --serp-cap=0 --rounds=2 runs free-only rounds, never passes 0 budget', { skip: HAVE_DATA ? false : 'private review-texts repo not checked out (Mac-only acceptance run)' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gapb-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'gap-recovery-batch.js'), '--rounds=2', '--bd-cap=0', '--serp-cap=0', '--', '--dry-run', '--limit=3'], {
    env: { ...process.env, GAP_RECOVERY_STATE_DIR: dir, BD_REQ_BUDGET: '', SERP_QUERY_BUDGET: '' }, encoding: 'utf8', timeout: 300000,
  });
  const rows = fs.existsSync(path.join(dir, 'batch-rounds.jsonl')) ? fs.readFileSync(path.join(dir, 'batch-rounds.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  assert.ok(rows.length >= 1, r.stdout + r.stderr);
  assert.equal(rows[0].exit, 0, r.stdout + r.stderr);
  for (const row of rows) { assert.equal(row.mode, 'free_only'); assert.ok(!row.spend || (!row.spend.bd && !row.spend.serp)); }
  assert.doesNotMatch(r.stdout, /spend cap reached/);
});
