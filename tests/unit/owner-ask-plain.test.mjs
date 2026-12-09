// BRO-9096: OWNERASKPLAIN (advisory). An ask the owner must act on carries no bare card id and a claude.ai link.
// End-to-end runs of the real .claude/hooks/verify-edits.sh, same harness as schedule-ask-gate.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSyncStdinFile } from '../helpers/spawn-stdin-file.mjs';

const REPO_ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..', '..');
const HOOK = path.join(REPO_ROOT, '.claude', 'hooks', 'verify-edits.sh');

function runHook(closing, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownerplain-'));
  const tp = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'Tell me what you found.' } }) + '\n');
  const r = spawnSyncStdinFile('bash', [HOOK], {
    input: JSON.stringify({ transcript_path: tp, session_id: 'ownerplain-test', stop_hook_active: false, last_assistant_message: closing }),
    encoding: 'utf8',
    env: { ...process.env, HOME: dir, CLAUDE_CODE_REMOTE: 'true', LINEAR_API_KEY: '', BOARD_GATE_DISABLED: '1', SHIP_CHECK_COVERAGE_DISABLE: '1', ...env },
    timeout: 60000,
    killSignal: 'SIGKILL',
  });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
const FLAG = /OWNERASKPLAIN \(advisory\)/;
const LINK = 'https://claude.ai/code/session_01ABCDEFGHIJ';

test('a bare card id inside a DECISION NEEDED block is flagged (the owner cannot act on "BRO 3235")', () => {
  const r = runHook(`DECISION NEEDED: should BRO-3235 ship the new hook?\nWhy this is your call: it changes how sessions end.\nMy recommendation: yes.\nDefault: it stays off.\n\nTalk to me here: ${LINK}\n\nACTION NEEDED FROM YOU — answer the question above`);
  assert.match(r.stderr, FLAG);
  assert.match(r.stderr, /bare card id/);
});

test('an ask with no claude.ai link is flagged', () => {
  const r = runHook('DECISION NEEDED: should the header say Scores or Ratings?\nWhy this is your call: wording readers see.\nMy recommendation: Scores.\nDefault: stays Scores.\n\nACTION NEEDED FROM YOU — pick a word');
  assert.match(r.stderr, /no claude\.ai link/);
});

test('a plain ask with a link and no ids is clean', () => {
  const r = runHook(`DECISION NEEDED: should the header say Scores or Ratings?\nWhy this is your call: wording readers see.\nMy recommendation: Scores.\nDefault: stays Scores.\n\nAnswer here: ${LINK}\n\nACTION NEEDED FROM YOU — pick a word`);
  assert.doesNotMatch(r.stderr, FLAG);
});

test('"Nothing needed from you" is exempt, and so is a card id outside the ask lines', () => {
  const r = runHook('Fixed the header. Card BRO-9096 has the details.\n\nNothing is still running.\nNothing needed from you.\n\nSAFE TO ARCHIVE — all landed');
  assert.doesNotMatch(r.stderr, FLAG);
});

test('a REPORT-BACK line is not a bare id, and OWNERASK_PLAIN_MODE=off silences the check', () => {
  const bad = 'DECISION NEEDED: ship BRO-1?\nWhy this is your call: taste.\nDefault: no.\n\nACTION NEEDED FROM YOU — answer';
  assert.match(runHook(bad).stderr, FLAG);
  assert.doesNotMatch(runHook(bad, { OWNERASK_PLAIN_MODE: 'off' }).stderr, FLAG);
});

test('it never blocks: exit 0 and no block code on stdout', () => {
  const r = runHook('DECISION NEEDED: ship BRO-1?\nWhy this is your call: taste.\nDefault: no.\n\nACTION NEEDED FROM YOU — answer');
  assert.doesNotMatch(r.stdout, /OWNERASKPLAIN/);
});
