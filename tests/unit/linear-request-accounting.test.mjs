// BRO-8857: exercise the real transports, including accounting before exit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ledger = require('../../scripts/lib/linear-usage-ledger.js');
const linear = require('../../scripts/lib/linear-client.js');
const { createNetworkGraphql } = require('../../scripts/lib/linear.js');

function setup(t) {
  const saved = { ...process.env };
  Object.assign(process.env, {
    LINEAR_API_KEY: 'accounting-test-key',
    LINEAR_USAGE_LEDGER_DISABLED: '1',
    GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'Accounting test', GITHUB_JOB: 'run',
  });
  ledger.resetSharedLedgerForTests();
  const logs = [];
  t.mock.method(console, 'error', (line) => logs.push(line));
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    ledger.resetSharedLedgerForTests();
  });
  return logs;
}

function response(status, remaining, body = { data: { ok: true } }) {
  return { status, headers: new Map([
    ['x-ratelimit-requests-remaining', String(remaining)],
    ['x-ratelimit-requests-limit', '2500'],
  ]), json: async () => body };
}

test('each real HTTP attempt is attributed before exit without logging request contents', async (t) => {
  const logs = setup(t);
  process.env.LINEAR_USAGE_LEDGER_DISABLED = '0';
  const replies = [response(429, 0), response(200, 17), response(200, 15)];
  t.mock.method(globalThis, 'fetch', async () => replies.shift());
  await linear.graphql('query($id: String!) { issue(id: $id) { id } }',
    { id: 'private-variable' }, { sleepFn: async () => {}, onRetry: () => {} });
  await createNetworkGraphql()('mutation { commentCreate { success } }', { body: 'private-comment' });
  const snap = ledger.getSharedLedger().snapshot();
  assert.equal(snap.requests, 3);
  assert.equal(snap.rateLimited, 1);
  assert.equal(snap.remainingMin, 0);
  assert.equal(snap.remainingLast, 15);
  assert.match(snap.caller, /linear-request-accounting.test.mjs\|Accounting test#run$/);
  const events = logs.filter((line) => line.startsWith('[linear-request] '))
    .map((line) => JSON.parse(line.slice('[linear-request] '.length)));
  assert.equal(events.length, 3, 'a running or terminated worker must not need an exit flush');
  assert.deepEqual(events.map((e) => e.requests), [1, 2, 3]);
  assert.deepEqual(events.map((e) => e.status), [429, 200, 200]);
  assert.ok(events.every((e) => e.caller === snap.caller));
  assert.deepEqual(events.map((e) => e.operation), ['query issue', 'query issue', 'mutation commentCreate']);
  assert.doesNotMatch(logs.join('\n'), /accounting-test-key|private-variable|private-comment/);
});

test('network failures and GraphQL rate limits count attempts without double-counting bodies', async (t) => {
  const logs = setup(t);
  process.env.LINEAR_USAGE_LEDGER_DISABLED = '0';
  const replies = [
    new TypeError('fetch failed'),
    response(200, 0, { errors: [{ message: 'rate limited', extensions: { code: 'RATELIMITED' } }] }),
    response(200, 20),
  ];
  t.mock.method(globalThis, 'fetch', async () => {
    const result = replies.shift();
    if (result instanceof Error) throw result;
    return result;
  });
  await linear.graphql('query { viewer { id } }', {}, { sleepFn: async () => {}, onRetry: () => {} });
  const snap = ledger.getSharedLedger().snapshot();
  assert.equal(snap.requests, 3);
  assert.equal(snap.rateLimited, 1);
  assert.deepEqual(snap.status, { network: 1, 200: 2, '429-body': 1 });
  assert.equal(snap.ops['query viewer'], 3);
  const events = logs.map((line) => JSON.parse(line.slice('[linear-request] '.length)));
  assert.deepEqual(events.map((e) => e.requests), [1, 2, 2, 3]);
  assert.deepEqual(events.map((e) => e.status), ['network', 200, '429-body', 200]);
  assert.deepEqual(events.map((e) => e.rateLimited), [0, 0, 1, 1]);
});

test('the existing opt-out also suppresses live request logs outside CI', async (t) => {
  const logs = setup(t);
  delete process.env.GITHUB_ACTIONS;
  t.mock.method(globalThis, 'fetch', async () => response(200, 20));
  await linear.graphql('query { viewer { id } }');
  assert.deepEqual(logs, []);
  process.env.LINEAR_USAGE_LEDGER_DISABLED = '0';
  await linear.graphql('query { viewer { id } }');
  assert.equal(logs.length, 1, 'Mac and cloud callers must be visible too');
});

test('logging failure cannot change the transport response or hide accounting', async (t) => {
  setup(t);
  process.env.LINEAR_USAGE_LEDGER_DISABLED = '0';
  t.mock.method(console, 'error', () => { throw new Error('closed stderr'); });
  t.mock.method(globalThis, 'fetch', async () => response(200, 2));
  assert.deepEqual(await linear.graphql('query { viewer { id } }'), { ok: true });
  assert.equal(ledger.getSharedLedger().snapshot().requests, 1);
});
