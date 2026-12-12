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

// BRO-8857 incident caller: bsc-reconcile.js's started-zombie sweep read every
// job-done card one by one (1,300 requests per sweep, ~35/min for an evening).
// Pinned through the real client and the shared ledger: one listing page plus
// one read per card that is actually started, however long the ledger grows.
test('the started-zombie sweep costs one listing plus one read per started card', async (t) => {
  setup(t);
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { sweepLinearStartedZombies } = require('../../scripts/bsc-reconcile.js');
  const { JOB_EVENTS } = require('../../scripts/lib/dispatch-ledger.js');
  const entries = [];
  for (let n = 1; n <= 200; n++) {
    entries.push({ event: JOB_EVENTS.SPAWNED, taskId: `linear:BRO-${n}`, jobId: `j${n}`, cwd: `/nonexistent/wt${n}`, ts: '2026-09-01T00:00:00.000Z' });
    entries.push({ event: JOB_EVENTS.DONE, taskId: `linear:BRO-${n}`, jobId: `j${n}`, ts: '2026-09-01T01:00:00.000Z' });
  }
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const { query } = JSON.parse(init.body);
    seen.push(query);
    if (/\bissues\s*\(/.test(query)) {
      return response(200, 2000, { data: { issues: { nodes: [{ identifier: 'BRO-7' }], pageInfo: { hasNextPage: false } } } });
    }
    // The one listed card has since closed: stale, no further reads or writes.
    return response(200, 1999, { data: { issue: { identifier: 'BRO-7', title: 'x', description: '', state: { type: 'completed' }, comments: { nodes: [] } } } });
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-8857-sweep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = await sweepLinearStartedZombies({ dryRun: false, deps: {
    readLedgerEntriesFn: () => entries, reportFn: () => {},
    statePath: path.join(dir, 'state.json'), ledgerPath: path.join(dir, 'ledger.jsonl'),
  } });
  assert.equal(out.ran, true);
  assert.equal(seen.length, 2, `expected 1 listing + 1 issue read for 200 candidates, got ${seen.length}`);
  assert.equal(ledger.getSharedLedger().snapshot().requests, 2);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.ok(state.lastRunTs, 'a finished sweep starts the 6h clock');
});
