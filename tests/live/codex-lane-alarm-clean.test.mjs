// BRO-6134 VERIFY: reads the real outside signals and passes only when no Codex lane:class is
// confirmed breached on two consecutive hourly checks. Read-only (no --alert).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const CHECKABLE_FROM = Date.parse('2026-10-26T00:00:00Z');

// BRO-10184: where no source can be read (the Land job and the unattended acceptance runner have no
// Linear key and no GitHub token) the alarm exits 2. That is "cannot tell", so the test skips: a run
// with zero passing tests is never counted as a pass, and it no longer fails a landing that touches
// this file.
test('no Codex lane breach is confirmed', { skip: Date.now() < CHECKABLE_FROM && 'not checkable before the RECHECK-AFTER date' }, (t) => {
  const r = spawnSync('node', ['scripts/codex-lane-alarm.js', '--strict', '--unknown-ok'], { encoding: 'utf8' });
  if (r.status === 2 && /no source readable/.test(r.stderr || '')) return t.skip('no source readable here: cannot tell');
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});
