// BRO-8845: per-caller Linear usage ledger.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const L = require('./linear-usage-ledger.js');

const hdr = (remaining, limit = 2500) =>
  new Map([
    ['x-ratelimit-requests-remaining', String(remaining)],
    ['x-ratelimit-requests-limit', String(limit)],
  ]);

test('callerKey: script basename plus workflow, local fallback', () => {
  assert.equal(L.callerKey({ argv: ['node', '/a/b/send-owner-decision-emails.js'], env: { GITHUB_WORKFLOW: 'Owner decision emails' } }), 'send-owner-decision-emails.js|Owner decision emails');
  assert.equal(L.callerKey({ argv: ['node', '/a/x.js'], env: {} }), 'x.js|local');
  assert.equal(L.callerKey({ argv: ['node'], env: {} }), 'unknown|local');
});

test('operationName: names queries, mutations and anonymous ones', () => {
  assert.equal(L.operationName('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }'), 'mutation commentCreate');
  assert.equal(L.operationName('query($id: String!) { issue(id: $id) { id } }'), 'query issue');
  assert.equal(L.operationName('query Foo($a: Int) { teams { nodes { id } } }'), 'query Foo');
  assert.equal(L.operationName(''), 'unknown');
});

test('record: counts requests, ops, statuses and tracks min remaining', () => {
  const led = L.createLedger({ caller: 'a.js|wf' });
  led.record({ query: 'query { viewer { id } }', status: 200, headers: hdr(2000) });
  led.record({ query: 'query { viewer { id } }', status: 200, headers: hdr(1990) });
  led.record({ query: 'mutation { commentCreate { success } }', status: 429, headers: hdr(0) });
  led.record({ query: 'query { viewer { id } }', status: 200, headers: hdr(5) });
  const s = led.snapshot();
  assert.equal(s.requests, 4);
  assert.equal(s.rateLimited, 1);
  assert.equal(s.ops['query viewer'], 3);
  assert.equal(s.ops['mutation commentCreate'], 1);
  assert.equal(s.remainingMin, 0);
  assert.equal(s.remainingLast, 5);
  assert.equal(s.limit, 2500);
  assert.match(led.summaryLine(), /caller=a\.js\|wf requests=4 429s=1 remaining=5\/2500/);
});

test('record: tolerates missing headers, network errors and garbage', () => {
  const led = L.createLedger({ caller: 'b.js|local' });
  led.record({ query: 'query { a }' });
  led.record({ query: 'query { a }', status: undefined, headers: {} });
  led.record({ query: null, status: 200, headers: { 'x-ratelimit-requests-remaining': 'nope' } });
  led.record(undefined);
  const s = led.snapshot();
  assert.equal(s.requests, 4);
  assert.equal(s.remainingMin, null);
  assert.equal(s.status.error, 3);
});

test('flush: appends one JSONL row, prints in CI, skips empty and disabled, never throws', () => {
  const led = L.createLedger({ caller: 'c.js|wf' });
  assert.equal(L.flush(led, { env: {}, appendFile: () => assert.fail('empty ledger must not write') }), false);
  led.record({ query: 'query { a }', status: 200, headers: hdr(100) });
  const written = [];
  const logs = [];
  assert.equal(L.flush(led, { env: { LINEAR_USAGE_LEDGER_FILE: '/x/l.jsonl', GITHUB_ACTIONS: 'true' }, appendFile: (f, d) => written.push([f, d]), log: (m) => logs.push(m) }), true);
  assert.equal(written[0][0], '/x/l.jsonl');
  assert.equal(JSON.parse(written[0][1]).requests, 1);
  assert.ok(written[0][1].endsWith('\n'));
  assert.match(logs[0], /^\[linear-ledger\] caller=c\.js\|wf/);
  assert.equal(L.flush(led, { env: { LINEAR_USAGE_LEDGER_DISABLED: '1' }, appendFile: () => assert.fail('disabled') }), false);
  assert.equal(L.flush(led, { env: {}, appendFile: () => { throw new Error('disk full'); } }), false);
});

test('transports record every fetch attempt (both linear-client and linear.js)', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  process.env.LINEAR_API_KEY = 'test-key';
  process.env.LINEAR_USAGE_LEDGER_DISABLED = '1'; // no exit-hook file write from this test
  L.resetSharedLedgerForTests();
  globalThis.fetch = async () => ({
    status: 200,
    headers: hdr(1234),
    json: async () => ({ data: { ok: true } }),
  });
  try {
    const client = require('./linear-client.js');
    await client.graphql('query { viewer { id } }', {});
    const { createNetworkGraphql } = require('./linear.js');
    await createNetworkGraphql()('mutation { commentCreate { success } }', {});
    const snap = L.getSharedLedger().snapshot();
    assert.equal(snap.requests, 2);
    assert.equal(snap.remainingLast, 1234);
    assert.equal(snap.ops['query viewer'], 1);
    assert.equal(snap.ops['mutation commentCreate'], 1);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.LINEAR_USAGE_LEDGER_DISABLED;
    L.resetSharedLedgerForTests();
    void calls;
  }
});

// ── report CLI ─────────────────────────────────────────────────────────────
const R = require('../linear-usage-report.js');

test('report: ranks callers from JSONL rows and CI log lines', () => {
  const text = [
    JSON.stringify({ caller: 'a.js|wf', requests: 30, rateLimited: 0, remainingMin: 900, startedAt: '2026-12-06T10:00:00Z', ops: { 'query issues': 30 } }),
    JSON.stringify({ caller: 'a.js|wf', requests: 20, rateLimited: 1, remainingMin: 400, startedAt: '2026-12-06T12:00:00Z', ops: { 'query issues': 20 } }),
    '[linear-ledger] caller=b.js|wf2 requests=10 429s=0 remaining=800/2500 top=query issue=10',
    'torn {"caller":',
  ].join('\n');
  const agg = R.aggregate(R.parseLedgerLines(text), { hours: 2 });
  assert.equal(agg.total, 60);
  assert.equal(agg.ranked[0].caller, 'a.js|wf');
  assert.equal(agg.ranked[0].requests, 50);
  assert.equal(agg.ranked[0].remainingMin, 400);
  assert.equal(agg.ranked[0].perHour, 25);
  assert.equal(agg.ranked[1].caller, 'b.js|wf2');
});

test('report: cronRunsPerHour matches the cron shapes the repo uses', () => {
  assert.equal(R.cronRunsPerHour('*/20 * * * *'), 3);
  assert.equal(R.cronRunsPerHour('7,27,47 * * * *'), 3);
  assert.equal(R.cronRunsPerHour('37 * * * *'), 1);
  assert.equal(R.cronRunsPerHour('0 14 * * *'), 1 / 24);
});

// ── the three cuts ─────────────────────────────────────────────────────────
test('cut 1: owner-decision-emails asks Linear only for cards that can hold a decision', () => {
  const { QUERY } = require('../send-owner-decision-emails.js');
  assert.match(QUERY, /containsIgnoreCase: "DECISION NEEDED"/);
  assert.match(QUERY, /name: \{ eq: "awaiting-owner" \}/);
  // Every card findOwnerDecisions can return matches one of the two filters.
  const { findOwnerDecisions } = require('./owner-decision-notify.js');
  const cards = [
    { identifier: 'BRO-1', description: 'x\nDECISION NEEDED: pick A or B' },
    { identifier: 'BRO-2', description: 'plain', labels: { nodes: [{ name: 'awaiting-owner' }] } },
    { identifier: 'BRO-3', description: 'plain card' },
  ];
  const kept = findOwnerDecisions(cards).map((d) => d.identifier).sort();
  assert.deepEqual(kept, ['BRO-1', 'BRO-2']);
});

test('cut 2: the open-issues query is unchanged by default and filters by state type on request', () => {
  const { buildOpenIssuesWithDescriptionsQuery: q } = require('./linear-dispatch.js');
  assert.match(q(), /state: \{ type: \{ nin: \["completed","canceled","duplicate"\] \} \}/);
  assert.match(q({ onlyStateTypes: ['started'] }), /state: \{ type: \{ in: \["started"\] \} \}/);
  const src = require('node:fs').readFileSync(new URL('../linear-reclaim-abandoned.js', import.meta.url), 'utf8');
  assert.equal((src.match(/listOpenIssuesWithDescriptions\(\)/g) || []).length, 0, 'reclaim sweeps must pass onlyStateTypes');
});

test('cut 3: getTeam is fetched once per process, and a failure is not cached', async () => {
  const realFetch = globalThis.fetch;
  process.env.LINEAR_API_KEY = 'test-key';
  process.env.LINEAR_USAGE_LEDGER_DISABLED = '1';
  const client = require('./linear-client.js');
  let calls = 0;
  let fail = true;
  globalThis.fetch = async () => {
    calls++;
    if (fail) throw Object.assign(new Error('boom'), { name: 'Error' });
    return { status: 200, headers: new Map(), json: async () => ({ data: { teams: { nodes: [{ id: 't', key: 'BRO', states: { nodes: [] } }] } } }) };
  };
  try {
    client.resetTeamCacheForTests();
    await assert.rejects(client.getTeam());
    fail = false;
    const before = calls;
    const [a, b] = await Promise.all([client.getTeam(), client.getTeam()]);
    await client.getTeam();
    assert.equal(calls - before, 1);
    assert.equal(a, b);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.LINEAR_USAGE_LEDGER_DISABLED;
    client.resetTeamCacheForTests();
  }
});

// Class guard (BRO-8845): a transport that calls bare fetch(API_URL) escapes the ledger.
test('class guard: no Linear transport bypasses trackedFetch', () => {
  const fs = require('node:fs');
  for (const f of ['linear-client.js', 'linear.js']) {
    const src = fs.readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    assert.equal(/\bfetch\(\s*API_URL/.test(src), false, `${f} calls fetch(API_URL) directly; use trackedFetch`);
    assert.match(src, /trackedFetch\(API_URL/);
  }
});

test('cut 2 end to end: the client forwards onlyStateTypes to the query it sends; searchIssues still works', async () => {
  const realFetch = globalThis.fetch;
  process.env.LINEAR_API_KEY = 'test-key';
  process.env.LINEAR_USAGE_LEDGER_DISABLED = '1';
  const client = require('./linear-client.js');
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body).query);
    return { status: 200, headers: new Map(), json: async () => ({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } }) };
  };
  try {
    await client.listOpenIssuesWithDescriptions(undefined, { onlyStateTypes: ['started'] });
    await client.listOpenIssuesWithDescriptions();
    await client.searchIssues('anything');
    assert.match(sent[0], /state: \{ type: \{ in: \["started"\] \} \}/);
    assert.match(sent[1], /nin: \["completed","canceled","duplicate"\]/);
    assert.equal(sent.length >= 3, true, 'searchIssues must reach the network instead of throwing');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.LINEAR_USAGE_LEDGER_DISABLED;
  }
});

test('flush: a failing file append does not lose the CI log line', () => {
  const led = L.createLedger({ caller: 'd.js|wf' });
  led.record({ query: 'query { a }', status: 200, headers: hdr(10) });
  const logs = [];
  assert.equal(L.flush(led, { env: { GITHUB_ACTIONS: 'true' }, appendFile: () => { throw new Error('read-only'); }, log: (m) => logs.push(m) }), false);
  assert.match(logs[0], /min=10/);
});
