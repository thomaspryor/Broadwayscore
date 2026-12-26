// BRO-8502: gather-reviews CLI exit code when --shows ids are unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { decideGatherExit } = createRequire(import.meta.url)('./gather-reviews-exit.js');
const nf = id => ({ showId: id, success: false, error: 'Show not found' });
const ok = id => ({ showId: id, success: true, filesCreated: 1 });

test('all unknown -> exit 2 and ids listed', () => {
  const d = decideGatherExit([nf('a'), nf('b')], ['a', 'b']);
  assert.equal(d.exitCode, 2);
  assert.deepEqual(d.unknownShowIds, ['a', 'b']);
});
test('some unknown -> exit 0 but ids reported', () => {
  const d = decideGatherExit([ok('a'), nf('b')], ['a', 'b']);
  assert.equal(d.exitCode, 0);
  assert.deepEqual(d.unknownShowIds, ['b']);
});
test('none unknown -> exit 0', () => assert.equal(decideGatherExit([ok('a')], ['a']).exitCode, 0));
test('other failures are not unknown ids', () =>
  assert.equal(decideGatherExit([{ showId: 'a', success: false, error: 'boom' }], ['a']).exitCode, 0));
test('time-budget deferral (no results) stays exit 0', () => assert.equal(decideGatherExit([], ['a']).exitCode, 0));
test('time-budget deferral: processed ones all unknown but others deferred -> exit 0', () =>
  assert.equal(decideGatherExit([nf('a')], ['a', 'b']).exitCode, 0));
