// BRO-9346: the Stop chain reads a project thread's real closing (post_message texts + a verdict from thread state).
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { currentTurn, threadClosing, adaptStopInput, isMidwork, VERDICTS } from './thread-stop-input.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const wake = (t = 'hi') => ({ type: 'user', origin: { kind: 'human' }, projectsUserTurn: true, message: { content: `<wake reason="mention"><message trigger="true" from="human" trust="principal">${t}</message></wake>` } });
const tool = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name, input }] } });
const text = (t) => ({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
const result = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } };
const feedback = { type: 'user', isMeta: true, message: { content: 'Stop hook feedback: run /wrap-up' } };

test('the turn starts at the last wake or relay, not at tool results or Stop hook feedback', () => {
  const recs = [wake('old'), tool('mcp__hearthbot__post_message', { text: 'old' }), wake('new'), tool('Bash', {}), result, feedback, text('x')];
  assert.equal(currentTurn(recs).length, 4);
  const relay = { type: 'user', message: { content: '<coordinator-relay><relay>go</relay></coordinator-relay>' } };
  assert.equal(currentTurn([wake(), text('a'), relay, text('b')]).length, 1);
  const withShot = { type: 'user', message: { content: [{ type: 'image', source: {} }, { type: 'text', text: '<wake reason="mention"></wake>' }] } };
  assert.equal(currentTurn([wake(), tool('mcp__hearthbot__set_thread_resolved', { resolved: true }), withShot, text('b')]).length, 1, 'a wake with a screenshot still starts a turn');
});

test('resolving the thread is SAFE TO ARCHIVE, with the posted text before it', () => {
  const c = threadClosing([tool('mcp__hearthbot__post_message', { text: 'Done, it is live.' }), result, tool('mcp__hearthbot__set_thread_resolved', { resolved: true })]);
  assert.match(c, /^Done, it is live\./);
  assert.equal(c.trim().split('\n').pop(), VERDICTS.resolved);
});

test('a decision card is ACTION NEEDED FROM YOU with a You need to: line', () => {
  const c = threadClosing([tool('mcp__hearthbot__request_decision', { question: 'Ship A or B?', options: [{ label: 'A', consequence: 'a' }, { label: 'B', consequence: 'b' }] })]);
  assert.match(c, /DECISION CARD: Ship A or B\?/);
  assert.match(c, /^You need to: answer the decision card/m);
  assert.match(c.trim().split('\n').pop(), /^ACTION NEEDED FROM YOU/);
});

test('reopening (resolved:false) and mid-work turns get no made-up verdict, so the stall gates read the prose as posted', () => {
  assert.equal(threadClosing([tool('mcp__hearthbot__post_message', { text: "Next up: the land run. I'll check back." })]), "Next up: the land run. I'll check back.");
  for (const turn of [[tool('mcp__hearthbot__set_thread_resolved', { resolved: false })], [tool('Bash', {})]]) assert.equal(isMidwork(threadClosing(turn)), true);
  assert.equal(isMidwork(threadClosing([tool('mcp__hearthbot__set_thread_resolved', { resolved: true })])), false);
});

test('the last of resolve and ask wins, and a call that errored did nothing', () => {
  const ask = tool('mcp__hearthbot__request_decision', { question: 'Q?', options: [] });
  const resolve = tool('mcp__hearthbot__set_thread_resolved', { resolved: true });
  assert.match(threadClosing([resolve, ask]).trim().split('\n').pop(), /^ACTION NEEDED FROM YOU/);
  assert.equal(threadClosing([ask, resolve]).trim().split('\n').pop(), VERDICTS.resolved);
  const bad = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x9', name: 'mcp__hearthbot__set_thread_resolved', input: { resolved: true } }] } };
  const err = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x9', is_error: true, content: 'refused' }] } };
  assert.equal(isMidwork(threadClosing([bad, err])), true);
});

test("the session's own verdict line wins", () => {
  const c = threadClosing([text('NO-VERIFY: docs only\nKEEP OPEN — land run, Monitor wakes me'), tool('mcp__hearthbot__set_thread_resolved', { resolved: true })]);
  assert.equal(c.trim().split('\n').pop(), 'KEEP OPEN — land run, Monitor wakes me');
});

test('adaptStopInput rewrites last_assistant_message from the transcript; the CLI fails open on bad input', () => {
  const d = mkdtempSync(join(tmpdir(), 'tsi-'));
  try {
    const p = join(d, 't.jsonl');
    writeFileSync(p, [wake(), tool('mcp__hearthbot__post_message', { text: 'Fixed.' }), result, tool('mcp__hearthbot__set_thread_resolved', { resolved: true })].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const out = JSON.parse(adaptStopInput(JSON.stringify({ transcript_path: p, last_assistant_message: '', stop_hook_active: false })));
    assert.equal(out.stop_hook_active, false);
    assert.equal(out.thread_midwork, false);
    assert.equal(out.thread_resolved, true);
    assert.match(out.last_assistant_message, /Fixed\.\n\nSAFE TO ARCHIVE/);
    const r = spawnSync('node', [join(ROOT, 'scripts/lib/thread-stop-input.mjs')], { input: 'not json', encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, 'not json');
  } finally { rmSync(d, { recursive: true, force: true }); }
});
