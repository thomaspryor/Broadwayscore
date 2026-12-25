// BRO-5043: requires the real rollup (CLAUDE.md rule 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('./llm-usage-summary.js');
const { ledgerTotalsForMonth, reconcile } = require('./llm-spend-reconcile.js');

const rows = [
  { ts: '2026-11-08T01:00:00Z', workflow: 'Old', script: 'a.js', model: 'gemini-2.5-flash', calls: 10, unknownCalls: 0, costUsd: 1 },
  { ts: '2026-11-08T02:00:00Z', provider: 'openai', workflow: 'W', script: 'scripts/b.js', model: 'gpt-4o', calls: 4, unknownCalls: 1, costUsd: 3, dupCalls: 2 },
  { ts: '2026-11-08T03:00:00Z', provider: 'gemini', workflow: 'W', script: 'scripts/c.js', model: 'gemini-2.5-pro', calls: 2, unknownCalls: 0, costUsd: 0.5, groundedCalls: 2 },
  { ts: '2026-11-07T23:59:59Z', provider: 'gemini', workflow: 'X', script: 'd.js', model: 'gemini-2.5-flash', calls: 1, unknownCalls: 0, costUsd: 99 },
];

test('rows without a provider are Gemini, and totals split by provider', () => {
  const s = S.summarize(rows, { fromMs: Date.parse('2026-11-08T00:00:00Z') });
  assert.equal(s.providers.gemini.usd, 1.5);
  assert.equal(s.providers.gemini.groundedCalls, 2);
  assert.equal(s.providers.openai.usd, 3);
  assert.equal(s.providers.openai.dupCalls, 2);
  assert.equal(s.callers[0].script, 'scripts/b.js', 'callers sorted by cost');
});

test('digestTitle covers one UTC day only and names the top callers', () => {
  const t = S.digestTitle(rows, '2026-11-08');
  assert.match(t, /^2026-11-08 · LLM APIs \(metered estimate, not the full bill\): Gemini est \$1\.50 \(12 calls; 2 search-grounded\) · OpenAI est \$3\.00 \(4 calls; 2 repeats, 1 unpriced\)/);
  assert.match(t, /top: scripts\/b\.js \[W\] \$3\.00; a\.js \[Old\] \$1\.00; scripts\/c\.js \[W\] \$0\.50$/);
  assert.ok(!t.includes('99'), 'the previous day is excluded');
  assert.equal(S.digestTitle(rows, '2026-01-01'), null);
});

test('readRows tolerates a missing file and corrupt lines', () => {
  assert.deepEqual(S.readRows('/nonexistent/ledger.jsonl'), []);
});

test('subscription checks count as activity only, even when the CLI reports a cost', () => {
  const check = { ts: '2026-12-01T00:00:00Z', provider: 'anthropic', calls: 1 };
  const usage = [
    { ...check, auth: 'oauth', costUsd: 9 },
    { ...check, auth: 'oauth', costUsd: null },
    { ...check, auth: 'api-key', costUsd: 1 },
    { ...check, kind: 'batch', costUsd: 2 },
  ];
  assert.deepEqual(ledgerTotalsForMonth(usage, '2026-12').anthropic, { usd: 3, calls: 4, unpricedCalls: 0 });
  assert.match(S.digestTitle(usage, '2026-12-01'), /Claude est \$3\.00 \(4 calls\)/);
  const result = reconcile({ rows: usage, month: '2026-12', receipts: { '2026-12': { anthropic: { usd: 3 } } } });
  assert.deepEqual(result.flagged, []);
});

test('unpriced includes missing estimates and partial usage without counting either twice', () => {
  const entry = { ts: '2026-12-07T12:00:00Z', script: 'caller.js' }; // legacy Gemini
  const usage = [
    { ...entry, calls: 2, unknownCalls: 0, inputTokens: 400, costUsd: null },
    { ...entry, calls: 1, unknownCalls: 1, costUsd: null },
    { ...entry, calls: 5, unknownCalls: 1, costUsd: 2 },
    { ...entry, calls: 1, unknownCalls: 0, costUsd: 0 },
  ];
  const { providers, callers } = S.summarize(usage);
  assert.equal(providers.gemini.unknownCalls, 2);
  assert.equal(providers.gemini.unpricedCalls, 4);
  assert.equal(callers[0].unpricedCalls, 4);
  assert.match(S.digestTitle(usage, '2026-12-07'), /9 calls; 4 unpriced/);
  assert.deepEqual(ledgerTotalsForMonth(usage, '2026-12').gemini, { usd: 2, calls: 9, unpricedCalls: 4 });
  for (const receipts of [{}, { '2026-12': { gemini: { usd: 2 } } }]) {
    assert.match(reconcile({ rows: usage, month: '2026-12', receipts }).lines[0], /4 unpriced calls/);
  }
});

test('monthly totals use UTC instants across year boundaries and skip malformed rows', () => {
  const usage = [
    null,
    { ts: '2026-12-not-a-date', calls: 1, costUsd: 50 },
    { ts: '2026-12-01T00:30:00+01:00', calls: 1, costUsd: 10 },
    { ts: '2027-01-01T00:30:00+01:00', calls: 1, costUsd: 2 },
    { ts: '2027-01-01T00:00:00Z', calls: 1, costUsd: 10 },
  ];
  assert.deepEqual(ledgerTotalsForMonth(usage, '2026-12'), { gemini: { usd: 2, calls: 1, unpricedCalls: 0 } });
});

test('corrupt counters cannot concatenate totals or claim more unpriced calls than activity', () => {
  const ts = '2026-12-01T00:30:00Z';
  const usage = [
    { ts, calls: '4', unknownCalls: '1', groundedCalls: -3, dupCalls: 1.5 },
    { ts, calls: 2, costUsd: 1, unknownCalls: 10, groundedCalls: 1, dupCalls: 1 },
    { ts, calls: -1, costUsd: null, unknownCalls: 5 },
    { ts, calls: 3, costUsd: 0, auth: 'oauth', unknownCalls: 2 },
  ];
  const { providers, callers } = S.summarize(usage);
  assert.deepEqual(providers.gemini, { usd: 1, calls: 5, unknownCalls: 4, unpricedCalls: 2, groundedCalls: 1, dupCalls: 1 });
  assert.equal(callers[0].unpricedCalls, 2);
  assert.deepEqual(ledgerTotalsForMonth(usage, '2026-12').gemini, { usd: 1, calls: 5, unpricedCalls: 2 });
});

test('provider names are plain data even when they match inherited object keys', () => {
  const row = { ts: '2026-12-04T00:00:00Z', provider: 'constructor', calls: 1, costUsd: 2 };
  assert.deepEqual(ledgerTotalsForMonth([row], '2026-12').constructor, { usd: 2, calls: 1, unpricedCalls: 0 });
});

test('invalid estimates never lower spend and a call can perform several searches', () => {
  const row = { ts: '2026-12-04T00:00:00Z', calls: 1, costUsd: -1, groundedCalls: 3, dupCalls: 9 };
  const totals = S.summarize([row]).providers.gemini;
  assert.equal(totals.usd, 0);
  assert.equal(totals.unpricedCalls, 1);
  assert.equal(totals.groundedCalls, 3);
  assert.equal(totals.dupCalls, 1);
  for (const month of ['2026-13', '2026-00', 'bad']) {
    assert.deepEqual(ledgerTotalsForMonth([row], month), {});
  }
});
