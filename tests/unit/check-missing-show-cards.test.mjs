import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkMissingShowCards, listOpenBoard } from '../../scripts/lib/check-missing-show-cards.js';

test('reports every matching open card from a single board traversal', async () => {
  let calls = 0;
  const lines = [];
  const code = await checkMissingShowCards(async () => {
    calls++;
    return [
      { identifier: 'BRO-1', title: 'Missing show: One', url: 'https://example.com/1' },
      { identifier: 'BRO-2', title: 'Other card' },
      { identifier: 'BRO-3', title: 'Missing show: Two' },
    ];
  }, line => lines.push(line));
  assert.equal(calls, 1);
  assert.equal(code, 1);
  assert.deepEqual(lines, ['BRO-1: Missing show: One (https://example.com/1)', 'BRO-3: Missing show: Two']);
});

test('reads all pages and rejects incomplete or looping pages', async () => {
  const cursors = [];
  const rows = await listOpenBoard(async (_query, vars) => {
    cursors.push(vars.after);
    return { issues: vars.after === null
      ? { nodes: [{ title: 'Missing show: One' }], pageInfo: { hasNextPage: true, endCursor: 'next' } }
      : { nodes: [{ title: 'Missing show: Two' }], pageInfo: { hasNextPage: false } } };
  }, 'query');
  assert.equal(rows.length, 2);
  assert.deepEqual(cursors, [null, 'next']);
  await assert.rejects(listOpenBoard(async () => ({}), 'query'), /Invalid open-issues response/);
  await assert.rejects(listOpenBoard(async () => ({ issues: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'same' } } }), 'query'), /Invalid open-issues cursor/);
});

test('passes only when there are no matches and propagates board errors', async () => {
  const lines = [];
  assert.equal(await checkMissingShowCards(async () => [{ title: 'Other' }], line => lines.push(line)), 0);
  assert.deepEqual(lines, ['No open Missing show: cards.']);
  await assert.rejects(checkMissingShowCards(async () => { throw new Error('offline'); }), /offline/);
  await assert.rejects(checkMissingShowCards(async () => null), /Invalid open-issues response/);
});
