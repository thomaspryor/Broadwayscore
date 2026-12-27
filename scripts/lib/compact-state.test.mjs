import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseTranscript, renderState, statePath, MAX_CHARS } = require('./compact-state.js');
const CLI = path.join(path.dirname(new URL(import.meta.url).pathname), 'compact-state.js');

const line = (o) => JSON.stringify(o) + '\n';
const user = (content) => line({ type: 'user', message: { role: 'user', content } });
const assistant = (content) => line({ type: 'assistant', message: { role: 'assistant', content } });
const tool = (name, input) => ({ type: 'tool_use', id: 't', name, input });

function sampleTranscript() {
  return [
    user('Fix the BRO-4321 image bug on the show page'),
    user([{ type: 'text', text: '<system-reminder>ignore me</system-reminder>' }]),
    assistant([{ type: 'text', text: 'Looking.' }, tool('Bash', { command: 'grep -rn ShowImage src/ | head' })]),
    assistant([tool('Edit', { file_path: 'src/components/ShowImage.tsx', old_string: 'a', new_string: 'b' })]),
    assistant([tool('Write', { file_path: 'scripts/lib/new-helper.js', content: 'x' })]),
    assistant([tool('Edit', { file_path: 'src/components/ShowImage.tsx', old_string: 'b', new_string: 'c' })]),
    assistant([{ type: 'text', text: 'Done.\nEXECUTED: npx tsc --noEmit — 0 errors\nVERIFY: node scripts/x.js' }]),
    line({ type: 'assistant', isSidechain: true, message: { content: [tool('Edit', { file_path: 'SIDECHAIN.md' })] } }), // subagent transcripts flag every line; kept
    user('now also check the London rows'),
    user('Another Claude session sent a message:\n<agent-message from="abc">[Subagent hand-back] report text</agent-message>'),
    user('[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event'),
    line({ type: 'user', isMeta: true, message: { role: 'user', content: 'Base directory for this skill: /x\n\nMost plans have serious gaps. ## Instructions ' + 'skill body '.repeat(40) } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation...' } }),
    assistant([{ type: 'text', text: '- **EXECUTED:** node scripts/y.js — ok' }]),
    'not json at all\n',
  ].join('');
}

test('parseTranscript keeps the owner prompts, edits, commands, evidence and cards; drops injected blocks; keeps sidechain lines (subagent transcripts)', () => {
  const f = parseTranscript(sampleTranscript());
  assert.deepEqual(f.prompts, ['Fix the BRO-4321 image bug on the show page', 'now also check the London rows']);
  assert.deepEqual(f.edits, ['src/components/ShowImage.tsx', 'scripts/lib/new-helper.js', 'src/components/ShowImage.tsx', 'SIDECHAIN.md']);
  assert.deepEqual(f.bash, ['grep -rn ShowImage src/ | head']);
  assert.deepEqual(f.evidence, ['EXECUTED: npx tsc --noEmit — 0 errors', 'VERIFY: node scripts/x.js', '- **EXECUTED:** node scripts/y.js — ok']);
  assert.deepEqual(f.cards, ['BRO-4321']);
});

test('a long genuine ask (a pasted brief) is kept and truncated, not dropped; isMeta turns are skipped even without a marker', () => {
  const brief = 'Please audit every London venue row and ' + 'detail '.repeat(500);
  const f = parseTranscript(user(brief) + line({ type: 'user', isMeta: true, message: { content: 'short injected text with no marker' } }));
  assert.equal(f.prompts.length, 1);
  assert.ok(f.prompts[0].startsWith('Please audit every London venue row'));
  const md = renderState(f, null);
  assert.match(md, /Please audit every London venue row/);
});

test('after many turns the first ask is labelled as possibly superseded', () => {
  const f = parseTranscript(['first ask', 'second', 'third', 'fourth', 'latest ask'].map(user).join(''));
  const md = renderState(f, null);
  assert.match(md, /original ask, may be superseded: first ask/);
  assert.match(md, /- latest ask/);
  assert.doesNotMatch(md, /- second/);
});

test('renderState is markdown, de-duplicates edits, and stays under MAX_CHARS even for a huge transcript', () => {
  const f = parseTranscript(sampleTranscript());
  const md = renderState(f, { branch: 'claude/x', status: ['M src/a.ts'], lastCommit: 'abc123 msg' });
  assert.match(md, /^# Compaction checkpoint/);
  assert.match(md, /BRO-4321/);
  assert.match(md, /branch: claude\/x/);
  assert.equal((md.match(/src\/components\/ShowImage\.tsx/g) || []).length, 1, 'edits are unique');
  assert.match(md, /EXECUTED: npx tsc/);
  const big = parseTranscript(Array.from({ length: 3000 }, (_, i) => assistant([tool('Edit', { file_path: `file-${i}.ts` })]) + user('x'.repeat(2000))).join(''));
  assert.ok(renderState(big, null).length <= MAX_CHARS);
});

test('CLI auto mode: PreCompact writes the checkpoint, SessionStart(compact) restores it as additionalContext, other events are no-ops', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-state-test-'));
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, sampleTranscript());
  const sid = `test-${process.pid}-${Date.now()}`;
  const run = (input) => execFileSync('node', [CLI, 'auto'], { input: JSON.stringify(input), encoding: 'utf8' });

  assert.equal(run({ hook_event_name: 'SessionStart', source: 'startup', session_id: sid }), '', 'startup prints nothing');
  assert.equal(run({ hook_event_name: 'SessionStart', source: 'compact', session_id: sid }), '', 'nothing to restore yet');
  assert.equal(run({ hook_event_name: 'PreCompact', trigger: 'auto', session_id: sid, transcript_path: transcript, cwd: dir }), '');
  assert.ok(fs.existsSync(statePath(sid, transcript)), 'checkpoint file written, keyed by session + transcript');

  const out = JSON.parse(run({ hook_event_name: 'SessionStart', source: 'compact', session_id: sid, transcript_path: transcript }));
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /BRO-4321/);
  assert.match(out.hookSpecificOutput.additionalContext, /ShowImage\.tsx/);
  assert.match(out.hookSpecificOutput.additionalContext, /It is not proof/);
  assert.ok(!fs.existsSync(statePath(sid, transcript)), 'restore consumes the checkpoint');
  assert.equal(run({ hook_event_name: 'SessionStart', source: 'compact', session_id: sid, transcript_path: transcript }), '', 'a second restore finds nothing (no stale re-injection)');

  // A subagent sharing the parent's session_id gets its own file (keyed by transcript basename).
  const subDir = path.join(dir, 'subagents'); fs.mkdirSync(subDir);
  const subT = path.join(subDir, 'agent-abc123.jsonl'); fs.writeFileSync(subT, user('subagent task: sweep the logs'));
  run({ hook_event_name: 'PreCompact', trigger: 'auto', session_id: sid, transcript_path: subT, cwd: dir });
  run({ hook_event_name: 'PreCompact', trigger: 'auto', session_id: sid, transcript_path: transcript, cwd: dir });
  assert.notEqual(statePath(sid, subT), statePath(sid, transcript));
  const subOut = JSON.parse(run({ hook_event_name: 'SessionStart', source: 'compact', session_id: sid, transcript_path: subT }));
  assert.match(subOut.hookSpecificOutput.additionalContext, /sweep the logs/);
  assert.doesNotMatch(subOut.hookSpecificOutput.additionalContext, /BRO-4321/);
  // Restore without a transcript_path falls back to the session-level file.
  const mainOut = JSON.parse(run({ hook_event_name: 'SessionStart', source: 'compact', session_id: sid }));
  assert.match(mainOut.hookSpecificOutput.additionalContext, /BRO-4321/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('renderState truncates on a line boundary and keeps the ask and status lines ahead of commands', () => {
  const f = parseTranscript(Array.from({ length: 400 }, (_, i) => assistant([tool('Bash', { command: `cmd-${i} ` + 'x'.repeat(150) })])).join('') + user('the ask') + assistant([{ type: 'text', text: 'EXECUTED: node x.js — ok' }]));
  f.edits = Array.from({ length: 40 }, (_, i) => `very/long/path/number/${i}/${'y'.repeat(120)}.ts`);
  const md = renderState(f, null);
  assert.ok(md.length <= MAX_CHARS);
  assert.match(md, /the ask/);
  assert.match(md, /EXECUTED: node x\.js/);
  assert.ok(md.endsWith('\n…(truncated)'));
  const lastKept = md.slice(0, -'\n…(truncated)'.length).split('\n').pop();
  assert.ok(lastKept.startsWith('- ') || lastKept.startsWith('#') || lastKept === '', `cut on a line boundary, got: ${lastKept.slice(0, 40)}`);
});

test('CLI never fails on garbage input', () => {
  const out = execFileSync('node', [CLI, 'auto'], { input: 'not json', encoding: 'utf8' });
  assert.equal(out, '');
});

// BRO-10031. A previous decision topic helps a resumed session recover context.
// It cannot answer the question or approve a release.
test('recover only a prior topic from an assistant decision heading', () => {
  for (const label of ['DECISION NEEDED', '**DECISION NEEDED**']) {
    const heading = label + ' \u2014 Check the two page previews.';
    const msg = assistant([{ type: 'text', text: 'Preview ready.\r\n' + heading + '\r\nMore details.' }]);
    const md = renderState(parseTranscript(msg + msg), null);
    assert.match(md, /Earlier decision topic.*Check the two page previews\./);
    assert.match(md, /check the latest owner reply/i);
    assert.equal(md.split('Check the two page previews.').length, 2);
    assert.doesNotMatch(md, /More details/);
  }
});

test('omit examples, malformed markers and non-assistant material', () => {
  const marker = 'DECISION NEEDED \u2014 Preview A';
  const other = [user(marker), user([{ type: 'tool_result', content: marker }]),
    assistant([tool('Other', { message: marker })]), line({type: 'assistant', isMeta: true,
      message: {role: 'assistant', content: [{type: 'text', text: marker}]}})];
  const ticks = String.fromCharCode(96).repeat(3);
  for (const text of [
    '> ' + marker, '    ' + marker, 'Example ' + marker, '- ' + marker,
    '**' + marker, marker.replace('ED ', 'ED** '), 'Decision needed — A',
    'DECISION NEEDED — ', 'DECISION NEEDED —  Two spaces',
    'DECISION NEEDED \u2013 En dash', 'DECISION NEEDED --- ASCII',
    ticks + 'text\n' + marker + '\n' + ticks, '~~~\n' + marker + '\n~~~',
    ticks + ticks + '\n' + ticks + '\n' + marker + '\n' + ticks + ticks,
  ]) other.push(assistant([{ type: 'text', text }]));
  other.push(assistant([{ type: 'text', text: ticks }, { type: 'text', text: marker + '\n' + ticks }]));
  for (const row of other) assert.doesNotMatch(renderState(parseTranscript(row), null), /Earlier decision topic/);
});

test('keep the latest topic bounded, preserve existing colon entries and the checkpoint cap', () => {
  const say = (text) => assistant([{ type: 'text', text }]);
  const ask = 'DECISION NEEDED — ';
  const old = say(ask + 'First page');
  const newer = say(ask + 'Second page ' + 'x'.repeat(4000) + ' OMIT');
  const evidence = Array.from({length: 24}, (_, i) => say('VERIFY: ' + i + 'x'.repeat(300))).join('');
  const md = renderState(parseTranscript(old + newer + evidence), null);
  assert.match(md, /Earlier decision topic.*Second page/);
  assert.doesNotMatch(md, /First page| OMIT/);
  assert.ok(md.length <= MAX_CHARS);
  const colon = 'DECISION NEEDED: First page';
  const legacy = parseTranscript(old + say(colon));
  assert.deepEqual(legacy.evidence, [colon]);
  assert.doesNotMatch(renderState(legacy, null), /Earlier decision topic/);
  const same = parseTranscript(say(colon) + old);
  assert.equal(renderState(same, null).split('First page').length, 2);
});

test('a repeated topic still fits when earlier evidence fills the budget', () => {
  const long = Array.from({length: 9}, (_, i) => 'VERIFY: ' + i + 'x'.repeat(300)).join('\n');
  const topic = 'One final preview';
  const msg = assistant([{ type: 'text', text: long + '\nDECISION NEEDED: ' + topic + '\nDECISION NEEDED — ' + topic }]);
  const output = renderState(parseTranscript(msg), null);
  assert.equal(output.split(topic).length, 2);
  assert.ok(output.length <= MAX_CHARS);
});

test('new checkpoints are private even under a permissive umask', (t) => {
  if (process.platform === 'win32') return t.skip('Unix file modes');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-mode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const run = 'process.umask(0o022);require(process.argv[1]).writeCheckpoint({session_id:"mode-test"});';
  execFileSync(process.execPath, ['-e', run, CLI], { env: { ...process.env, TMPDIR: dir } });
  const root = path.join(dir, 'bsc-compact-state');
  const files = fs.readdirSync(root).filter(name => name.endsWith('.md'));
  assert.equal(files.length, 1);
  assert.equal(fs.statSync(path.join(root, files[0])).mode & 0o777, 0o600);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
});

test('keep the decision visible even when a long list of edits exhausts the checkpoint', () => {
  const msg = assistant([{ type: 'text', text: '**DECISION NEEDED** — Confirm mobile choice' }]);
  const git = { branch: 'example', lastCommit: 'example', status: Array.from({length: 30}, (_, i) => i + 'x'.repeat(201)) };
  const output = renderState(parseTranscript(msg), git);
  assert.match(output, /Earlier decision topic.*Confirm mobile choice/);
  assert.ok(output.length <= MAX_CHARS);
});
