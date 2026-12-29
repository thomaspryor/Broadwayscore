// BRO-6134 VERIFY: reads the real outside signals and passes only when no Codex lane:class is
// confirmed breached on two consecutive hourly checks. Read-only (no --alert).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const { strictRunCannotTell } = createRequire(import.meta.url)('../../scripts/lib/codex-lane-health.js');

const CHECKABLE_FROM = Date.parse('2026-10-26T00:00:00Z');

// BRO-10184: where the alarm cannot look, the test skips. The Land job and the unattended acceptance
// runner have no Linear key: there the alarm exits 2 (nothing readable) or exits 1 with the hand-back
// notes unread, and a breach it reports from GitHub alone can be false. A run with zero passing tests
// is never counted as a pass. The decision is strictRunCannotTell (scripts/lib/codex-lane-health.js),
// tested in tests/unit/codex-runner-second-wave.test.mjs.
test('no Codex lane breach is confirmed', { skip: Date.now() < CHECKABLE_FROM && 'not checkable before the RECHECK-AFTER date' }, (t) => {
  const r = spawnSync('node', ['scripts/codex-lane-alarm.js', '--strict', '--unknown-ok'], { encoding: 'utf8' });
  if (strictRunCannotTell({ status: r.status, stderr: r.stderr })) return t.skip('a source this check needs cannot be read here: cannot tell');
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});
