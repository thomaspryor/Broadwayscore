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

test('BRO-9689: a run-window month range may be dropped from an id, only with the matching source title', () => {
  const pair = { oldId: 'degenerates-dec-jan-off-broadway-2026', newId: 'degenerates-return-off-broadway-2026', expectTitle: 'Degenerates' };
  const row = { id: pair.oldId, title: 'Degenerates', category: 'off-broadway', titleNormalizedFrom: 'Degenerates (Dec-Jan)' };
  assert.equal(pairState(pair, [row]).state, 'pending');
  assert.match(pairState(pair, [{ ...row, titleNormalizedFrom: undefined }]).problem, /nothing to fix/);
  assert.match(pairState({ ...pair, newId: 'degenerates-jan-feb-off-broadway-2026' }, [row]).problem, /nothing to fix/);
});

test('BRO-9689: run-window removal keeps the base name and market-year suffix', () => {
  const { isRunWindowRemoval } = require('../../scripts/lib/rename-show-id-pair-state.js');
  const from = 'degenerates-dec-jan-off-broadway-2026';
  assert.equal(isRunWindowRemoval(from, 'degenerates-return-off-broadway-2026'), true);
  assert.equal(isRunWindowRemoval(from, 'other-show-off-broadway-2026'), false);
  assert.equal(isRunWindowRemoval(from, 'degenerates-return-off-broadway-2027'), false);
});
