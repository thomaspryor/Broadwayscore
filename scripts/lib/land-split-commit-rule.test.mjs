// BRO-9625: "land preflight refused this push before it ran" hit 65 of 82 sessions because nothing told a
// session up front to commit and push land/ in separate commands. Both places a session reads at start
// must state it, and it must stay aligned with the preflight's own message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HEAD_MOVED_BLOCK_MESSAGE } from './land-preflight.mjs';

const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('session-start rules tell sessions to commit and push in separate commands', () => {
  for (const p of ['.claude/hooks/session-start.sh']) {
    assert.match(read(p), /never `git commit … && git push`/, `${p} must state the split-commit rule`);
    assert.match(read(p), /BRO-9625/, p);
  }
});

test('the preflight still refuses the combined shape with the split instruction', () => {
  assert.match(HEAD_MOVED_BLOCK_MESSAGE, /Run the commit as its own command/);
});
