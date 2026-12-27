import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { resolutionForIssue, checkResolution, main, keyFromSlug } = require('./inbox-review-resolution.js');
const line = 'INBOX-RESOLUTION: The stale baseline caused the alarm and was corrected.';
const comment = (body, createdAt = '2026-12-01') => ({ body, createdAt });
const issue = (id, description = keyFromSlug('problem'), comments = []) => ({ identifier: id, title: 'From the inbox: problem', description, createdAt: id === 'BRO-2' ? '2026-12-02' : '2026-12-01', comments: { nodes: comments, pageInfo: { hasNextPage: false } } });
test('only the last real resolution comment counts', () => {
  assert.equal(resolutionForIssue({ description: line }).ok, false);
  for (const body of ['```\n' + line + '\n```', 'INBOX-RESOLUTION: too short', 'INBOX-RESOLUTION: TODO explain a long enough resolution here', 'INBOX-RESOLUTION: <a long placeholder explanation goes here>']) assert.equal(resolutionForIssue({ comments: { nodes: [comment(body)] } }).ok, false);
  assert.equal(resolutionForIssue({ comments: { nodes: [comment(line)] } }).ok, true);
  assert.equal(resolutionForIssue({ comments: { nodes: [comment('INBOX-RESOLUTION: no', '2026-12-02'), comment(line)] } }).ok, false);
});
test('exact marker and title, newest recurrence, and all comment pages', async () => {
  let calls = 0;
  const client = { TEAM_KEY: 'BRO', graphql: async (query, vars) => {
    calls++;
    if (calls === 1) {
      assert.match(query, /includeArchived: true/); assert.equal(vars.marker, keyFromSlug('problem'));
      const newest = issue('BRO-2'); newest.comments.pageInfo = { hasNextPage: true, endCursor: 'next' };
      return { issues: { nodes: [issue('BRO-1', keyFromSlug('problem'), [comment(line)]), issue('BRO-3', keyFromSlug('problem-long')), { ...issue('BRO-4'), title: 'Other' }, newest], pageInfo: { hasNextPage: false } } };
    }
    assert.equal(vars.id, 'BRO-2'); assert.equal(vars.after, 'next');
    return { issue: { comments: { nodes: [comment(line)], pageInfo: { hasNextPage: false } } } };
  } };
  assert.deepEqual(await checkResolution('problem', client), { ok: true, reason: 'inbox resolution recorded', id: 'BRO-2' });
  assert.equal(calls, 2);
  assert.equal((await checkResolution('problem', { graphql: async () => ({ issues: { nodes: [issue('BRO-3', keyFromSlug('problem-long'))] } }) })).reason, 'no inbox card has this key');
  await assert.rejects(checkResolution('problem', { graphql: async () => ({ issues: { nodes: [issue('BRO-1')], pageInfo: { hasNextPage: true } } }) }), /Incomplete/);
});
test('invalid keys are rejected before Linear and CLI reports failures', async () => {
  const client = { graphql: async () => { throw new Error('must not call'); } };
  assert.equal(await main(['--key=unnamed'], client), 2);
  assert.equal(await main(['--key=../bad'], client), 2);
  assert.equal(await main(['--key=problem'], { graphql: async () => ({ issues: { nodes: [] } }) }), 1);
  assert.equal(await main(['--key=problem'], client), 2);
});
test('a short key never picks up a card whose key only starts with it (BRO-9642 review)', async () => {
  const longer = { ...issue('BRO-9', keyFromSlug('problem-elsewhere'), [comment(line)]), createdAt: '2026-12-05' };
  const client = { TEAM_KEY: 'BRO', graphql: async () => ({ issues: { nodes: [longer, issue('BRO-1')], pageInfo: { hasNextPage: false } } }) };
  const r = await checkResolution('problem', client);
  assert.equal(r.id, 'BRO-1');
  assert.equal(r.ok, false);
});
test('a real resolution may use > and < in numbers; a <placeholder> may not', () => {
  assert.equal(resolutionForIssue({ comments: { nodes: [comment('INBOX-RESOLUTION: misses fell 6,838 -> 412 after the cache fix (>= 95% fewer)')] } }).ok, true);
});
test('a truncated lookup with no exact match is unreadable, not "no card"', async () => {
  const client = { TEAM_KEY: 'BRO', graphql: async () => ({ issues: { nodes: [issue('BRO-9', keyFromSlug('problem-elsewhere'))], pageInfo: { hasNextPage: true } } }) };
  await assert.rejects(checkResolution('problem', client), /Incomplete/);
});
