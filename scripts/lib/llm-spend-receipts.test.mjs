// BRO-10487: receipts stopped after October 2026, so the ledger check had nothing to compare and stayed quiet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const { reconcile, receiptsOverdue, readPrivateMeters } = require('./llm-spend-reconcile.js');

const row = (ts, provider, costUsd) => ({ ts, provider, calls: 1, unknownCalls: 0, costUsd });

test('a provider that had receipts before is overdue when the month has none', () => {
  const receipts = { _note: 'x', '2026-10': { openai: { usd: 580 } } };
  const rows = [row('2026-12-02T00:00:00Z', 'openai', 5), row('2026-12-02T00:00:00Z', 'anthropic', 5)];
  assert.deepEqual(receiptsOverdue(receipts, '2026-12'), ['openai'], 'even with an empty ledger');
  assert.deepEqual(reconcile({ rows, receipts, month: '2026-12' }).missingReceipts, ['anthropic', 'openai']);
  receipts['2026-12'] = { openai: { usd: 5 } };
  assert.deepEqual(receiptsOverdue(receipts, '2026-12'), []);
});

test('the CLI warns in CI about a missing receipt, and a mistyped month still exits 0', (t) => {
  const env = { PATH: process.env.PATH, GITHUB_ACTIONS: 'true', GEMINI_USAGE_LEDGER_PATH: path.join(makeTmpDir(t, 'bro10487-cli-'), 'none.jsonl') };
  const run = (m) => spawnSync(process.execPath, [new URL('../reconcile-llm-spend.js', import.meta.url).pathname, `--month=${m}`], { env, encoding: 'utf8' });
  assert.match(run('2099-01').stdout, /::warning title=LLM receipt missing::2099-01 gemini, openai/);
  assert.equal(run('2026-13').status, 0);
});

test('the private Show Takes meter counts toward the month it ran in', (t) => {
  const dir = makeTmpDir(t, 'bro10487-');
  const put = (m, f, r) => { const d = path.join(dir, 'analytics', 'show-takes', m); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, f), r.map((x) => JSON.stringify(x)).join('\n') + '\n{"cut'); };
  put('2026-12', '1-1.jsonl', [row('2026-12-31T23:50:00Z', 'openai', 2), row('2027-01-01T00:01:00Z', 'openai', 3)]);
  put('2027-01', '2-1.jsonl', [row('2027-01-02T00:00:00Z', 'openai', 4)]);
  put('2027-01', '2-1.json', [{ not: 'a meter' }]);
  const at = (month) => reconcile({ rows: readPrivateMeters([path.join(dir, 'none'), dir], month), receipts: {}, month }).lines[0];
  assert.match(at('2026-12'), /ledger \$2\.00/);
  assert.match(at('2027-01'), /ledger \$7\.00/);
  assert.deepEqual(readPrivateMeters([path.join(dir, 'none')], '2026-12'), []);
});
