// RULE21 BRO-8717: only allow year-only renames to the recorded opening year.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pairState } = require('../../scripts/lib/rename-show-id-pair-state.js');
const pair = { oldId: 'example-regional-2027', newId: 'example-regional-2025', expectTitle: 'Example' };
const row = { id: pair.oldId, title: 'Example', category: 'regional', openingDate: '2025-01-31' };
test('year correction requires the same base and the opening year', () => {
  assert.equal(pairState(pair, [row]).state, 'pending');
  assert.equal(pairState(pair, [{ ...row, id: pair.newId, aliases: [pair.oldId] }]).state, 'resume');
  for (const [p, r] of [
    [{ ...pair, newId: 'example-regional-2024' }, row],
    [{ ...pair, newId: 'other-regional-2025' }, row],
    [pair, { ...row, openingDate: null }],
    [pair, { ...row, openingDate: '2025' }],
    [{ ...pair, newId: pair.oldId }, row],
  ]) assert.ok(pairState(p, [r]).problem);
});
