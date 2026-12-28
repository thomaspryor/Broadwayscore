// BRO-10173 VERIFY for a "one check keeps turning back different cards" card: reads the runner's
// real hand-back notes and passes only when no check is confirmed turning back several different
// Codex cards. Other lane classes do not count here (tests/live/codex-lane-alarm-clean.test.mjs
// covers those), so a fixed check verifies while the lane is slow for another reason.
// Read-only: a bare run of the alarm never files a card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('no check is confirmed turning back several different Codex cards', () => {
  const r = spawnSync('node', ['scripts/codex-lane-alarm.js', '--strict', '--repeat-only'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});
