// scripts/tests/wakeless-earlier-wait.test.mjs
//
// BRO-8335: WAKELESS blocked a KEEP OPEN ending even when a real background wait
// (wait-for-land.js, check-prod-deploy.js --wait, ...) started in an EARLIER turn was
// still running, because _live_work() only counted waits launched after the owner's
// latest message. The fix counts an earlier-turn background Bash only on positive
// evidence that it is alive: a live process holds the task's "Output is being written
// to:" file open. These cases pipe real Stop payloads into the REAL hook (rule 15).
//
// Run: node --test scripts/tests/wakeless-earlier-wait.test.mjs (kept out of .claude/hooks: V1-V3-dispatch-status.test.mjs allows only wired hooks there)

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { spawnSyncStdinFile } from '../../tests/helpers/spawn-stdin-file.mjs';
import { randomUUID } from 'node:crypto';
import { realNowMs } from '../../tests/helpers/clock-shift.mjs'; // the hook runs on the real clock

const HOOK = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '.claude', 'hooks', 'verify-edits.sh');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wakeless-bro8335-'));
const STUB_ROOT = path.join(TMP, 'stubroot');
fs.mkdirSync(path.join(STUB_ROOT, 'scripts'), { recursive: true });
fs.writeFileSync(path.join(STUB_ROOT, 'scripts', 'linear-brain.js'), 'process.exit(0);\n');
const kids = [];
after(() => {
  for (const k of kids) { try { k.kill('SIGKILL'); } catch {} }
  fs.rmSync(TMP, { recursive: true, force: true });
});

const HOST_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['CLAUDE_CODE_REMOTE', 'CLAUDE_CODE_ENTRYPOINT', 'VE_ONLY_CODES', 'OPENAI_API_KEY'].includes(k)));
// Every other closing gate off: this file isolates WAKELESS.
const ENV = {
  ...HOST_ENV, CLAUDE_PROJECT_DIR: STUB_ROOT, BOARD_GATE_DISABLED: '1', SHIP_CHECK_COVERAGE_DISABLE: '1',
  LOOSEENDS_GATE_DISABLE: '1', WAKELESS_GATE_DISABLE: '0', CHILDWAIT_GATE_DISABLE: '1',
  CHILDJOBS_GATE_DISABLE: '1', CHILDWATCH_GATE_DISABLE: '1', DEADWAIT_GATE_DISABLE: '1', NEWSESSIONASK_GATE_DISABLE: '1',
  CLEARCLOSE_GATE_DISABLE: '1', ROOT_CAUSE_STOP_DISABLE: '1', LANDREFUSED_GATE_MODE: 'off', LANDUNCHECKED_REMOTE_CHECK: '0',
};
const CLOSE = 'The land is still running.\n\nStill running: the land run.\n\nYou need to: nothing.\n\nKEEP OPEN — waiting on the land run; its background wait wakes this session.';

function transcript(entries) {
  const p = path.join(TMP, `t-${randomUUID()}.jsonl`);
  const lines = [JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'land BRO-8335' } })];
  for (const e of entries) {
    if (e.owner) {
      lines.push(JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: e.owner } }));
      continue;
    }
    if (e.notice) {
      lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: e.notice } }));
      continue;
    }
    const id = `tu-${randomUUID()}`;
    lines.push(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: e.name, id, input: e.input }] } }));
    lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: e.result }] }, ...(e.ts ? { timestamp: e.ts } : {}) }));
  }
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

function runHook(t) {
  const home = fs.mkdtempSync(path.join(TMP, 'home-'));
  const r = spawnSyncStdinFile('bash', [HOOK], {
    input: JSON.stringify({ transcript_path: t, session_id: `wk-${randomUUID()}`, stop_hook_active: false, last_assistant_message: CLOSE }),
    encoding: 'utf8', env: { ...ENV, HOME: home }, timeout: 30_000, killSignal: 'SIGKILL',
  });
  return r;
}
const blocked = (r, why) => { assert.equal(r.status, 2, `${why}: expected BLOCKED, got ${r.status}: ${(r.stderr || '').slice(0, 300)}`); assert.match(r.stderr, /nothing will wake it/i); };
const allowed = (r, why) => assert.equal(r.status, 0, `${why}: expected allowed, got ${r.status}: ${(r.stderr || '').slice(0, 400)}`);

function bgWait(outFile, id = 'bwk8335aa') {
  return { name: 'Bash', input: { command: 'node scripts/lib/wait-for-land.js land/bro-8335-x 58 --prod=30', run_in_background: true, description: 'wait for land' },
    result: `Command running in background with ID: ${id}. Output is being written to: ${outFile}. You will be notified when it completes.` };
}
const OWNER1 = { owner: 'how is it going?' };
const OWNER2 = { owner: 'any news?' };

// A real background process writing to its output file, as the harness runs it.
function startHolder(outFile) {
  const fd = fs.openSync(outFile, 'a');
  const k = spawn('sleep', ['120'], { stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  kids.push(k);
  return k;
}

test('BRO-8335: a wait started two turns ago and still running passes WAKELESS', () => {
  const out = path.join(TMP, 'live.output');
  const k = startHolder(out);
  try {
    allowed(runHook(transcript([bgWait(out), OWNER1, OWNER2])), 'live earlier-turn wait');
  } finally { k.kill('SIGKILL'); }
});

test('BRO-8335: the same wait after its process exited blocks', async () => {
  const out = path.join(TMP, 'dead.output');
  const k = startHolder(out);
  k.kill('SIGKILL');
  await new Promise((res) => k.once('exit', res));
  blocked(runHook(transcript([bgWait(out), OWNER1, OWNER2])), 'killed earlier-turn wait');
});

test('BRO-8335: a real background command that FINISHED on its own leaves no holder', () => {
  const out = path.join(TMP, 'finished.output');
  const fd = fs.openSync(out, 'a');
  const r = spawnSync('bash', ['-c', 'echo done'], { stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  assert.equal(r.status, 0);
  blocked(runHook(transcript([bgWait(out), OWNER1, OWNER2])), 'finished earlier-turn wait');
});

test('BRO-8335: no running wait at all still blocks; a missing output file still blocks', () => {
  blocked(runHook(transcript([OWNER1, OWNER2])), 'nothing started');
  blocked(runHook(transcript([bgWait(path.join(TMP, 'never-created.output')), OWNER1])), 'output file missing');
});

test('BRO-8335: a live wait that completed (task-notification) does not count', () => {
  const out = path.join(TMP, 'notified.output');
  const k = startHolder(out);
  try {
    const t = transcript([bgWait(out, 'bwk8335nn'), OWNER1,
      { notice: '<task-notification>\n<task-id>bwk8335nn</task-id>\n<status>completed</status>\n</task-notification>' }]);
    blocked(runHook(t), 'notified wait');
  } finally { k.kill('SIGKILL'); }
});

function monitor(minutesAgo, expiresMin = 30) {
  return { name: 'Monitor', input: { command: 'until false; do sleep 5; done', description: 'wait', timeout_ms: expiresMin * 60000 },
    ts: new Date(realNowMs() - minutesAgo * 60000).toISOString(),
    result: `Monitor started (task bmon8335x, expires in ${expiresMin}m unless the source ends first; you get one notice at expiry).` };
}

test('BRO-8335: a Monitor started in an earlier turn passes only inside its expiry window', () => {
  allowed(runHook(transcript([monitor(5), OWNER1, OWNER2])), 'monitor inside expiry');
  blocked(runHook(transcript([monitor(45), OWNER1, OWNER2])), 'monitor past expiry');
  blocked(runHook(transcript([{ ...monitor(5), ts: undefined }, OWNER1, OWNER2])), 'monitor without a start time');
});
