// BRO-9100 / BRO-9086: the CHILDSTALL stop gate fired while a run_in_background
// Bash wait (wait-for-land, wait-for-run, check-prod-deploy --wait) was live.
// Replays the exact command shapes workers use and asserts each counts as
// something running, and that a finished, detached or expired one does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const G = createRequire(import.meta.url)('../../scripts/lib/child-session-wait-guard.js');
const MIN = 60000;
const NOW = Date.parse('2026-12-09T22:00:00Z');
const PROMPT = 'BRO-9100: work the card\nBUDGET: 6h\nREPORT-BACK: when finished, send_message to "@parent" with one line per card.\n';
const base = { firstPrompt: PROMPT, env: {}, reportBack: true, now: NOW, anchor: -1, done: [] };
const bg = (idx, command, age, extra = {}, taskId = `b${idx}`) => ({
  idx, name: 'Bash', ok: true, input: { command, run_in_background: true, ...extra }, taskId, startedAt: NOW - age * MIN,
});

const SHAPES = [
  'node scripts/lib/wait-for-land.js land/bro-5317-audit 60 --prod --prod-handoff 2>&1 | tail -8',
  'scripts/lib/wait-for-run.sh 123456 30 2>&1 | tail -5',
  'node scripts/check-prod-deploy.js HEAD --wait 2>&1 | tail -5',
  'bash scripts/lib/wait-for-run.sh 1; echo exit=$?',
];

for (const cmd of SHAPES) {
  test(`a live background wait is not a stall: ${cmd.slice(0, 40)}`, () => {
    assert.equal(G.isDetached(cmd), false);
    assert.equal(G.childStallDecision({ ...base, tools: [bg(3, cmd, 5)] }).block, false);
  });
}
test('the same wait stops counting once its completion notice arrived', () => {
  const t = bg(3, SHAPES[0], 5);
  assert.equal(G.childStallDecision({ ...base, tools: [t], done: [t.taskId] }).block, true);
});
test('a wait past the 30 min default timeout is dead; an explicit long timeout keeps it live', () => {
  assert.equal(G.childStallDecision({ ...base, tools: [bg(3, SHAPES[0], 45)] }).block, true);
  assert.equal(G.childStallDecision({ ...base, tools: [bg(3, SHAPES[0], 45, { timeout: 7200000 })] }).block, false);
});
test('a detached launcher is not a live wait', () => {
  assert.equal(G.childStallDecision({ ...base, tools: [bg(3, '(node scripts/lib/wait-for-land.js land/x 60 &) ; sleep 1', 1)] }).block, true);
});
test('a report to @parent after the wait clears the stall too', () => {
  const send = { idx: 9, name: 'mcp__claude-code-remote__send_message', ok: true,
    input: { session_id: '@parent', message: 'REPORT-BACK BRO-9100: checked' } };
  assert.equal(G.childStallDecision({ ...base, tools: [bg(3, SHAPES[0], 45), send] }).block, false);
});
