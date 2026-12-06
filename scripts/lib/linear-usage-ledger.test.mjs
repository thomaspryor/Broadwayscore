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
