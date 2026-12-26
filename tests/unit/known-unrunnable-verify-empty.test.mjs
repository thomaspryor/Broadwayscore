import test from 'node:test';
import assert from 'node:assert/strict';
// Run the generator scan too: an empty exception list must still match the real commands.
import { KNOWN_UNRUNNABLE } from './generated-verify-runs-in-gate.test.mjs';

test('card generators have no unrunnable VERIFY exceptions (BRO-9897)', () => {
  assert.deepEqual([...KNOWN_UNRUNNABLE], []);
});
