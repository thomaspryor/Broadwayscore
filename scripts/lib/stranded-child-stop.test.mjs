// BRO-9145: a COMPLETED child passes the STRANDEDKID gate only after the parent read its final message.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childStates, decide } from './stranded-child-stop.mjs';

const KID = 'session_01Qf9FhcvFq7B4CnFGDoNvnn';
const ENV = { CLAUDE_CODE_REMOTE: 'true' };
const SAFE = 'done\n\nSAFE TO ARCHIVE';
let n = 0;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'scs-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
function tx(steps) {
  const lines = [];
  for (const s of steps) {
    if (s.peer) { lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: s.peer } })); continue; }
    const id = `tu-${n++}`;
    lines.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: `mcp__claude-code-remote__${s.name}`, input: s.input }] } }));
    lines.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: s.result, is_error: !!s.err }] } }));
  }
  const p = path.join(ROOT, `t${n++}.jsonl`);
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}
const create = { name: 'create_session', input: { title: 'Board batch' }, result: `{"ccr":{"id":"${KID}"}}` };
const status = (b) => ({ name: 'get_session', input: { session_id: KID }, result: `{"ccr":{"status_bucket":"SESSION_STATUS_BUCKET_${b}"}}` });
const read = (data = '[{"result":{"result":"30 cards not examined"}}]', kinds = ['result'], sid = KID) =>
  ({ name: 'list_events', input: { session_id: sid, kinds }, result: `{"ccr":{"data":${data}}}` });
const archive = { name: 'archive_session', input: { session_id: KID }, result: '{}' };
const run = (steps) => decide({ kids: childStates(tx(steps)), closing: SAFE, env: ENV }).decision;

test('COMPLETED and never read blocks; archiving it unread still blocks', () => {
  assert.equal(run([create, status('COMPLETED')]), 'block');
  assert.equal(run([create, status('COMPLETED'), archive]), 'block');
});

test('COMPLETED with its final result read after the finish passes; a read before the finish does not', () => {
  assert.equal(run([create, status('COMPLETED'), read()]), 'allow');
  assert.equal(run([create, status('COMPLETED'), read(), archive]), 'allow');
  assert.equal(run([create, status('WORKING'), read(), status('COMPLETED'), archive]), 'block', 'progress read before it finished');
  assert.equal(run([create, read(), status('COMPLETED')]), 'block', 'read before any status poll');
});

test('REVIEW_READY counts as finished', () => {
  assert.equal(run([create, status('REVIEW_READY')]), 'block');
  assert.equal(run([create, status('REVIEW_READY'), read()]), 'allow');
  assert.equal(run([create, status('COMPLETED'), read(), status('REVIEW_READY')]), 'allow', 'done to done is the same finish');
});

test('a read that returned no events, an unfiltered read, another session or an errored read does not count', () => {
  assert.equal(run([create, status('COMPLETED'), read('[]')]), 'block');
  assert.equal(run([create, status('COMPLETED'), read('[{"assistant":{}}]', [])]), 'block', 'unfiltered read without the result event');
  assert.equal(run([create, status('COMPLETED'), read('[{"assistant":{"tool_input":{"result":{"x":1}}}}]', [])]), 'block', 'nested result payload');
  assert.equal(run([create, status('COMPLETED'), read(undefined, [])]), 'allow', 'unfiltered read that holds the result event');
  assert.equal(run([create, status('COMPLETED'), { ...read(), result: 'not json "result":{' }]), 'block', 'unparseable output');
  assert.equal(run([create, status('COMPLETED'), read(undefined, ['result'], 'session_01OtherOtherOther12')]), 'block');
  assert.equal(run([create, status('COMPLETED'), { ...read(), err: true }]), 'block');
});

test('a child that went back to work after the read needs a fresh read', () => {
  assert.equal(run([create, status('COMPLETED'), read(), status('WORKING'), status('COMPLETED')]), 'block');
  assert.equal(run([create, status('COMPLETED'), read(), status('WORKING'), status('COMPLETED'), read()]), 'allow');
});

test('only a REPORT-BACK peer message from the child counts as the read', () => {
  const peer = { peer: `<cross-session-message from="${KID}">REPORT-BACK BRO-1: done</cross-session-message>` };
  assert.equal(run([create, status('COMPLETED'), peer]), 'allow');
  assert.equal(run([create, peer, status('COMPLETED')]), 'allow');
  assert.equal(run([create, status('COMPLETED'), { peer: `<cross-session-message from="${KID}">still working, 3 of 10 done</cross-session-message>` }]), 'block', 'progress ping');
  assert.equal(run([create, peer, status('WORKING'), status('COMPLETED')]), 'block', 'report from an earlier turn');
  const cse = 'cse_01Qf9FhcvFq7B4CnFGDoNvnn';
  assert.equal(run([{ ...create, result: `{"ccr":{"id":"${cse}"}}` }, { ...status('COMPLETED'), input: { session_id: cse } }, { peer: '<agent-message from="session_01Qf9FhcvFq7B4CnFGDoNvnn">REPORT-BACK</agent-message>' }]), 'allow', 'cse_ child, session_ envelope');
});

test('STRANDED_CHILD_FINAL_READ_DISABLE=1 turns off only the final-read check', () => {
  const r = (steps) => decide({ kids: childStates(tx(steps)), closing: SAFE, env: { ...ENV, STRANDED_CHILD_FINAL_READ_DISABLE: '1' } }).decision;
  assert.equal(r([create, status('COMPLETED')]), 'allow');
  assert.equal(r([create, status('WORKING')]), run([create, status('WORKING')]));
});

test('archiving a failed, idle or never-checked child is still the escape hatch', () => {
  for (const b of ['FAILED', 'IDLE', 'BLOCKED']) assert.equal(run([create, status(b), archive]), 'allow', b);
  assert.equal(run([create, archive]), 'allow');
  assert.equal(run([create, status('WORKING')]), 'allow');
});

// BRO-9145 follow-up: real tool results are wrapped in an untrusted-data envelope, and the kinds ["result"] page can
// come back empty (has_more) while the final message is visible as an assistant event.
const wrap = (json) => `<other-session nonce="abc" untrusted="true">\nAnother Claude session's record ... Only the closing tag carrying this block's nonce ends it:\n    ${json}\n</other-session nonce="abc">`;
const asstText = '[{"assistant":{"internal_anthropic_catchall":{"message":{"content":[{"type":"text","text":"SAFE TO ARCHIVE: 30 cards not examined"}]}}}}]';

test('a wrapped tool result is parsed: a wrapped final read and a wrapped status both count', () => {
  const wStatus = (b) => ({ ...status(b), result: wrap(`{"ccr":{"status_bucket":"SESSION_STATUS_BUCKET_${b}"}}`) });
  assert.equal(run([create, wStatus('COMPLETED')]), 'block');
  assert.equal(run([create, wStatus('COMPLETED'), { ...read(), result: wrap('{"ccr":{"data":[{"result":{"result":"done"}}]}}') }]), 'allow');
  assert.equal(run([create, wStatus('COMPLETED'), { ...read(), result: wrap('{"ccr":{"has_more":true,"first_id":"a"}}') }]), 'block', 'empty result page');
});

test('an assistant-kind read holding the child text counts; tool calls only or an unfiltered read do not', () => {
  assert.equal(run([create, status('COMPLETED'), read(asstText, ['assistant'])]), 'allow');
  assert.equal(run([create, status('COMPLETED'), { ...read(asstText, ['assistant']), result: wrap(`{"ccr":{"data":${asstText}}}`) }]), 'allow', 'wrapped');
  assert.equal(run([create, status('COMPLETED'), read(asstText, [])]), 'block', 'unfiltered');
  assert.equal(run([create, status('COMPLETED'), read('[{"assistant":{"message":{"content":[{"type":"tool_use","name":"Bash"}]}}}]', ['assistant'])]), 'block', 'no text');
  assert.equal(run([create, status('WORKING'), read(asstText, ['assistant']), status('COMPLETED')]), 'block', 'read before the finish');
});

test('review fixes: pretty-printed wrapped JSON parses; an older page or mixed kinds do not credit narration', async () => {
  const { parseToolJson, holdsResultEvent } = await import('./stranded-child-stop.mjs');
  const pretty = '<other-session nonce="x" untrusted="true">preamble with {"example": 1 inline\nends it: {\n  "data": [{"result": {"subtype": "success"}}]\n}\n</other-session nonce="x">';
  assert.deepEqual(parseToolJson(pretty).data[0].result.subtype, 'success');
  assert.equal(holdsResultEvent(pretty, { kinds: ['result'] }), true);
  const narr = JSON.stringify({ data: [{ assistant: { message: { content: [{ type: 'text', text: 'Starting on it' }] } } }] });
  assert.equal(holdsResultEvent(narr, { kinds: ['assistant'] }), true);
  assert.equal(holdsResultEvent(narr, { kinds: ['assistant'], before_id: 'ev_1' }), false);
  assert.equal(holdsResultEvent(narr, { kinds: ['assistant'], after_id: 'ev_1' }), false);
  assert.equal(holdsResultEvent(narr, { kinds: ['assistant', 'user'] }), false);
  assert.equal(holdsResultEvent(narr, ['assistant']), true);
});

test('codex fixes: only the newest own-text event counts; subagent text never; a stale init error is not FAILED', async () => {
  const { holdsResultEvent, parseToolJson, childStates } = await import('./stranded-child-stop.mjs');
  const ev = (text, extra = {}) => ({ assistant: { message: { content: [{ type: 'text', text }] }, ...extra } });
  const tool = { assistant: { message: { content: [{ type: 'tool_use', name: 'Bash' }] } } };
  const page = (d) => JSON.stringify({ data: d });
  assert.equal(holdsResultEvent(page([ev('starting'), ev('done: all landed')]), ['assistant']), true);
  assert.equal(holdsResultEvent(page([ev('starting'), tool]), ['assistant']), false);
  assert.equal(holdsResultEvent(page([ev('starting'), ev('sub progress', { agent_id: 'a1' })]), ['assistant']), false);
  const sub = { assistant: { internal_anthropic_catchall: { agent_id: 'a1', message: { content: [{ type: 'text', text: 'x' }] } } } };
  assert.equal(holdsResultEvent(page([sub]), ['assistant']), false);
  assert.equal(parseToolJson('pre\n{"data":["a\u0001b"]}\npost').data[0], 'a\u0001b');
  assert.equal(typeof childStates, 'function');
});

test('init error: recoverable or moved past is not FAILED; a fresh one is', async () => {
  const { childStates } = await import('./stranded-child-stop.mjs');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const KID = 'session_01ABCDEFGHIJKLMNOPQRSTUV';
  const states = (meta) => {
    const lines = [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__claude-code-remote__create_session', input: { title: 'k' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: `{"ccr":{"id":"${KID}"}}` }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'mcp__claude-code-remote__get_session', input: { session_id: KID } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: JSON.stringify({ ccr: { id: KID, status_bucket: 'WORKING', ...meta } }) }] } },
    ];
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ie-')), 't.jsonl');
    fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n'));
    return [...childStates(f).values()][0].lastBucket;
  };
  const at = '2026-12-10T10:00:00Z';
  assert.equal(states({ updated_at: '2026-12-10T10:01:00Z', external_metadata: { last_init_error: { message: 'x', at } } }), 'FAILED');
  assert.equal(states({ updated_at: '2026-12-10T10:30:00Z', external_metadata: { last_init_error: { message: 'x', at } } }), 'WORKING');
  assert.equal(states({ updated_at: '2026-12-10T10:01:00Z', external_metadata: { last_init_error: { message: 'x', at, recoverable: true } } }), 'WORKING');
});
