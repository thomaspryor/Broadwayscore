import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const E = require('../lib/handback-carry-evidence.js');
const R = require('../lib/codex-runner.js');
const at = '2026-11-30T00:00:00Z';
test('classifier: none, plain only, and carried (real outOfTimeBody output)', () => {
  assert.equal(E.verdict(E.classify([])).pass, false);
  const plain = R.outOfTimeBody({ attempt: 1, patch: '', outOfTime: 'the review', hardStopMinutes: 180 });
  const carried = R.outOfTimeBody({ attempt: 1, patch: 'diff --git a/x b/x\n', outOfTime: 'the review', hardStopMinutes: 180 });
  assert.equal(E.verdict(E.classify([{ createdAt: at, body: plain, issue: 'BRO-1' }])).pass, false);
  assert.equal(E.verdict(E.classify([{ createdAt: at, body: plain, issue: 'BRO-1' }, { createdAt: at, body: carried, issue: 'BRO-2' }])).pass, true);
  assert.equal(E.classify([{ createdAt: '2026-11-01T00:00:00Z', body: carried, issue: 'BRO-3' }]).total, 0); // pre-landing ignored
});

test('fetchHandBacks follows the cursor across pages and surfaces a failed request', async () => {
  const node = (n) => ({ createdAt: at, body: `## Codex runner: out of time ${n}`, issue: { identifier: `BRO-${n}` } });
  const calls = [];
  const gql = async (_q, v) => {
    calls.push(v.after);
    return v.after === null
      ? { comments: { nodes: [node(1), node(2)], pageInfo: { hasNextPage: true, endCursor: 'c1' } } }
      : { data: { comments: { nodes: [node(3)], pageInfo: { hasNextPage: false, endCursor: null } } } };
  };
  const rows = await E.fetchHandBacks(at, gql);
  assert.deepEqual(calls, [null, 'c1']);
  assert.deepEqual(rows.map((r) => r.issue), ['BRO-1', 'BRO-2', 'BRO-3']);
  await assert.rejects(() => E.fetchHandBacks(at, async () => { throw new Error('Linear HTTP 503'); }), /503/);
});
