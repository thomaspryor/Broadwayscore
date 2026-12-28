// LIVE-DATA-LANE: the class guard reads the committed public ledgers in data/audit, which bot commits change; it must run in the data-drift lane, not the blocking batch.
// BRO-9032. VERIFY: node --test scripts/lib/owner-voice.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const OV = require('./owner-voice.js');
const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const now = new Date('2026-12-08T12:00:00Z');

test('captures a real owner message', () => {
  const r = OV.captureTurn({ session_id: 's1', prompt: 'did you actually test this?' }, { env: {}, now });
  assert.equal(r.text, 'did you actually test this?');
  assert.equal(r.sessionId, 's1');
});

test('skips system notices, worker briefs, empty turns, other-session noise', () => {
  const skip = [
    '<system-reminder>x</system-reminder>',
    '[SYSTEM NOTIFICATION - NOT USER INPUT]\nCard: BRO-1',
    '<task-notification>done</task-notification>',
    'Card: BRO-9032. Claim it first',
    'BUDGET: 6h',
    'This session is being continued from a previous conversation',
    '   ',
  ];
  for (const p of skip) assert.equal(OV.captureTurn({ session_id: 's', prompt: p }, { env: {}, now }), null, p);
  assert.equal(OV.captureTurn({ session_id: 's', prompt: 'hi' }, { env: { BSC_WORKER: '1' }, now }), null);
  assert.equal(OV.captureTurn({ prompt: 'hi' }, { env: {}, now }), null);
  assert.equal(OV.captureTurn(null, { env: {}, now }), null);
});

test('strips system-reminder wrapping but keeps the owner words', () => {
  const r = OV.captureTurn({ session_id: 's', prompt: '<system-reminder>ctx</system-reminder>\nplease fix the badge' }, { env: {}, now });
  assert.equal(r.text, 'please fix the badge');
});

test('keywordLabel', () => {
  assert.equal(OV.keywordLabel('did you actually test this?'), 'correction');
  assert.equal(OV.keywordLabel('yes ship it'), 'approval');
  assert.equal(OV.keywordLabel('is it live yet'), 'status-question');
  assert.equal(OV.keywordLabel('add a footer'), 'other');
});

test('public row never carries text', () => {
  const pub = OV.toPublicRow({ v: 1, sessionId: 's', at: 'x', label: 'correction', theme: 't', surface: 'cli', text: 'SECRET verbatim' });
  assert.equal(pub.len, 15);
  assert.ok(!JSON.stringify(pub).includes('SECRET'));
  assert.ok(OV.assertPublicRow(pub));
});

test('assertPublicRow fails when a text-like field appears', () => {
  for (const k of ['text', 'quote', 'excerpt', 'prompt', 'message', 'examples', 'verbatim']) {
    assert.throws(() => OV.assertPublicRow({ v: 1, label: 'x', [k]: 'hi' }), /forbidden/, k);
  }
  assert.throws(() => OV.assertPublicRow({ v: 1, surprise: 1 }), /unknown/);
});

// The class guard the card asks for: the committed public ledgers must never gain owner text.
test('public ledgers hold no verbatim owner text field', () => {
  const dir = path.join(ROOT, 'data', 'audit');
  const files = fs.readdirSync(dir).filter((f) => /^(session-retro|owner-voice.*)\.jsonl$/.test(f));
  assert.ok(files.includes('session-retro.jsonl'));
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean)) {
      const row = JSON.parse(line);
      const bad = (o, p = '') => Object.entries(o || {}).flatMap(([k, v]) => [
        ...(/^(text|quote|quotes|excerpt|prompt|verbatim|examples?)$/i.test(k) ? [p + k] : []),
        ...(v && typeof v === 'object' && !Array.isArray(v) ? bad(v, `${p}${k}.`) : []),
      ]);
      assert.deepEqual(bad(row), [], `${f} row has a text-like field`);
      if (f.startsWith('owner-voice')) OV.assertPublicRow(row);
    }
  }
});

test('rankThemes compares this week to the prior four', () => {
  const day = 864e5, nowMs = Date.parse('2026-12-08T00:00:00Z');
  const rows = [];
  for (let i = 0; i < 16; i++) rows.push({ at: new Date(nowMs - (8 + i * 1.5) * day).toISOString(), label: 'correction', theme: 'did-you-test' });
  for (let i = 0; i < 2; i++) rows.push({ at: new Date(nowMs - (1 + i) * day).toISOString(), label: 'correction', theme: 'did-you-test' });
  rows.push({ at: new Date(nowMs - day).toISOString(), label: 'correction', theme: 'new-theme' });
  const rk = OV.rankThemes(rows, nowMs);
  const t = rk.find((r) => r.theme === 'did-you-test');
  assert.equal(t.week, 2);
  assert.ok(t.prior4Avg > 0);
  assert.equal(OV.themeDropped(t), true);
  assert.equal(OV.themeDropped(rk.find((r) => r.theme === 'new-theme')), false);
});

test('capture CLI writes the spool (real run, no sink)', async () => {
  const os = await import('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  const { run } = require('../owner-voice-capture.js');
  const env = { OWNER_VOICE_SPOOL_DIR: tmp, OWNER_VOICE_NO_SINK: '1' };
  assert.ok(run(JSON.stringify({ session_id: 'abc', prompt: 'that is wrong, i asked for X' }), env));
  assert.equal(run(JSON.stringify({ session_id: 'abc', prompt: '[SYSTEM NOTIFICATION - NOT USER INPUT] x' }), env), null);
  const lines = fs.readFileSync(path.join(tmp, 'spool.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).text, 'that is wrong, i asked for X');
});

test('sink mergeRows dedupes and splits by month', () => {
  const { mergeRows } = require('../owner-voice-sink.js');
  const r = { v: 1, sessionId: 's', at: '2026-12-08T01:00:00.000Z', text: 'a' };
  const m1 = mergeRows({}, [r, { ...r, at: '2026-11-30T01:00:00.000Z' }]);
  assert.deepEqual(Object.keys(m1).sort(), ['owner-voice/2026-11.jsonl', 'owner-voice/2026-12.jsonl']);
  const m2 = mergeRows(m1, [r]);
  assert.equal(m2['owner-voice/2026-12.jsonl'].trim().split('\n').length, 1);
});

test('worker session verdict: first prompt a brief => later prompts skipped', async () => {
  const os = await import('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  const { run } = require('../owner-voice-capture.js');
  const env = { OWNER_VOICE_SPOOL_DIR: tmp, OWNER_VOICE_NO_SINK: '1' };
  assert.equal(run(JSON.stringify({ session_id: 'w1', prompt: '[SYSTEM NOTIFICATION - NOT USER INPUT]\nCard: BRO-1' }), env), null);
  assert.equal(run(JSON.stringify({ session_id: 'w1', prompt: 'a later message in a worker' }), env), null);
  assert.ok(run(JSON.stringify({ session_id: 'h1', prompt: 'a human first message' }), env));
  assert.ok(run(JSON.stringify({ session_id: 'h1', prompt: '[SYSTEM NOTIFICATION x' }), env) === null);
  assert.ok(run(JSON.stringify({ session_id: 'h1', prompt: 'a second human message' }), env));
});

test('sink: a failed push keeps rows (requeue) and a second run pushes them (real git, local bare remote)', async () => {
  const os = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-sink-'));
  const bare = path.join(tmp, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const seed = path.join(tmp, 'seed');
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  fs.writeFileSync(path.join(seed, 'README'), 'x');
  execFileSync('git', ['-C', seed, 'add', '.']);
  execFileSync('git', ['-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'i']);
  execFileSync('git', ['-C', seed, 'push', '-q', bare, 'main']);
  const spool = path.join(tmp, 'spool');
  fs.mkdirSync(spool);
  fs.writeFileSync(path.join(spool, 'spool.jsonl'), JSON.stringify({ v: 1, sessionId: 's', at: '2026-12-08T01:00:00.000Z', text: 'that is wrong' }) + '\n');
  const script = path.join(ROOT, 'scripts', 'owner-voice-sink.js');
  // point the clone at the local bare repo through a stub module path override
  const wrapper = path.join(tmp, 'run.js');
  fs.writeFileSync(wrapper, `const m=require('module');const o=m._load;m._load=function(r,...a){const x=o.call(this,r,...a);if(/private-repo-clone/.test(r))return {clonePrivateRepo:(_,d)=>require('child_process').execFileSync('git',['clone','-q',${JSON.stringify(bare)},d])};return x;};process.exit(require(${JSON.stringify(script)}).main([]));`);
  const env = { ...process.env, OWNER_VOICE_SPOOL_DIR: spool };
  for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'REVIEW_TEXTS_TOKEN', 'GIT_CONFIG_COUNT']) delete env[k]; // keep the stubbed local clone path
  // run 1: remote rejects the push (pre-receive hook) => requeued
  const hook = path.join(bare, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  let failed = false;
  try { execFileSync("node", [wrapper], { env, stdio: "pipe" }); } catch (e) { failed = true; globalThis.__e = String(e.stderr); }
  assert.ok(failed, 'push should fail');
  assert.equal(fs.readFileSync(path.join(spool, 'spool.jsonl'), 'utf8').trim().split('\n').length, 1, 'row requeued');
  // run 2: remote accepts
  fs.rmSync(hook);
  fs.rmSync(path.join(spool, 'last-sink'), { force: true });
  execFileSync('node', [wrapper], { env, stdio: 'pipe' });
  assert.ok(!fs.existsSync(path.join(spool, 'spool.jsonl')) || fs.readFileSync(path.join(spool, 'spool.jsonl'), 'utf8') === '', 'spool emptied only after the push');
  assert.deepEqual(fs.readdirSync(spool).filter((f) => f.endsWith('.inflight')), []);
  const out = execFileSync('git', ['--git-dir', bare, 'show', 'main:owner-voice/2026-12.jsonl'], { encoding: 'utf8' });
  assert.match(out, /that is wrong/);
  assert.match(out, /"label":"correction"/);
});

test('brief detection: markers anywhere and very long prompts are not owner turns; artifact comments are kept', () => {
  assert.equal(OV.captureTurn({ session_id: 's', prompt: 'Please do X.\nREPORT-BACK BRO-1: line' }, { env: {}, now }), null);
  assert.equal(OV.captureTurn({ session_id: 's', prompt: 'x '.repeat(1400) }, { env: {}, now }), null);
  assert.ok(OV.captureTurn({ session_id: 's', prompt: '[Artifact comment sent to Claude] make the heading bigger' }, { env: {}, now }));
});

test('hook wrapper exits 0 on garbage stdin and never prints', async () => {
  const { spawnSyncStdinFile } = await import('../../tests/helpers/spawn-stdin-file.mjs');
  const r = spawnSyncStdinFile('bash', [path.join(ROOT, '.claude/hooks/owner-voice-capture.sh')], { input: 'not json', env: { ...process.env, OWNER_VOICE_NO_SINK: '1', OWNER_VOICE_SPOOL_DIR: fs.mkdtempSync('/tmp/ov-') }, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
});

test('public row: a free-form model theme that echoes private words is collapsed to the closed list', () => {
  const row = OV.toPublicRow({ v: 1, sessionId: 's', at: '2026-12-08T00:00:00Z', label: 'correction', theme: 'acme-corp-password-hunter2', text: 'secret' });
  assert.equal(row.theme, 'other-theme');
  assert.ok(OV.assertPublicRow(row));
  assert.throws(() => OV.assertPublicRow({ ...row, theme: 'acme-corp-password-hunter2' }), /closed list/);
});

test('verdicts: concurrent sessions each keep their own verdict (no shared file to overwrite)', async () => {
  const os = await import('node:os');
  const { spawn } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-conc-'));
  const mk = (sid, prompt) => new Promise((res) => {
    const c = spawn('node', [path.join(ROOT, 'scripts/owner-voice-capture.js')], { env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', OWNER_VOICE_SPOOL_DIR: dir, OWNER_VOICE_NO_SINK: '1' } });
    c.on('close', res); c.stdin.end(JSON.stringify({ session_id: sid, prompt }));
  });
  await Promise.all([
    ...Array.from({ length: 6 }, (_, i) => mk(`human-${i}`, `please fix the header number ${i}`)),
    ...Array.from({ length: 6 }, (_, i) => mk(`worker-${i}`, `Card: BRO-${i}. Claim it first. BUDGET: 6h`)),
  ]);
  for (let i = 0; i < 6; i++) {
    assert.equal(fs.readFileSync(path.join(dir, 'verdicts', `human-${i}`), 'utf8'), 'human');
    assert.equal(fs.readFileSync(path.join(dir, 'verdicts', `worker-${i}`), 'utf8'), 'worker');
  }
  assert.equal(fs.readFileSync(path.join(dir, 'spool.jsonl'), 'utf8').trim().split('\n').length, 6);
});

test('machine-written prompts are not owner turns (BRO-9032 first review)', () => {
  const skip = [
    'New board-workers firing. You are running in a fresh session',
    '<agent-message from="a1">\n[Subagent hand-back] report</agent-message>',
    '<cross-session-message from="bridge:x">hi</cross-session-message>',
    '<relay from="coordinator">hi</relay>',
    'Continue BRO-1: land script (bg task b1) should be done; read its output',
    'Read /Users/x/handover.md. You OWN end-to-end delivery of everything in it',
    'Check app CI run 48651514282 and ship run 1 for commit 3a09f57',
    'Check hook-replay (bmq) and land run 48666162775 results',
    'Check whether commit 2286a9a64f8 landed on origin/main',
    'Permission granted for this exact command only, as one whole string: "x"',
  ];
  for (const p of skip) assert.equal(OV.captureTurn({ session_id: 's', prompt: p }, { env: {}, now }), null, p);
  for (const p of ['Continue with option A', 'Check the poster is live', 'Continue', 'Read the reviews again please',
    'Continue BRO-9032 but skip the tests', 'Continue the handover', 'Check BRO-9032 landed?', 'Check commit 3a09f57 is live', 'Why is ~/Library/Logs/x.log empty?']) {
    assert.equal(OV.captureTurn({ session_id: 's', prompt: p }, { env: {}, now })?.text, p);
  }
});

test('a project-chat envelope is unwrapped to the verified owner message only', () => {
  const msg = (attrs, t) => `<wake reason="mention"><project type="project"><message ${attrs}>${t}</message></project></wake>`;
  assert.equal(OV.humanWords(msg('trigger="true" from="human" trust="principal"', 'where&#39;s the poster?')), "where's the poster?");
  assert.equal(OV.humanWords(msg('trigger="true" from="agent" trust="peer"', 'done')), '');
  assert.equal(OV.humanWords(msg('name="a>b" trigger="true" from="human" trust="principal"', 'ship it')), 'ship it');
  assert.equal(OV.looksLikeBrief('<wake>' + 'x '.repeat(2000)), false);
  assert.equal(OV.looksLikeBrief('<system-reminder>c</system-reminder>\n<wake>' + 'x '.repeat(2000)), false);
  assert.equal(OV.humanWords(`<wake><message from="agent">${'a'.repeat(20000)}</message><message trigger="true" from="human" trust="principal">did you test this?</message></wake>`), 'did you test this?');
  const t0 = Date.now(); OV.humanWords('<wake>' + '<message '.repeat(100000)); assert.ok(Date.now() - t0 < 2000);
  assert.equal(OV.humanWords(msg('from="human" trust="principal"', 'older context')), '');
});

test('a routine session: its stored prompt is skipped, a later owner reply is kept', async () => {
  const os = await import('node:os');
  const { run } = require('../owner-voice-capture.js');
  const env = { OWNER_VOICE_SPOOL_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-')), OWNER_VOICE_NO_SINK: '1', CLAUDE_CODE_ENTRYPOINT: 'remote_trigger' };
  assert.equal(run(JSON.stringify({ session_id: 'r1', prompt: 'Weekly job: REPORT-BACK ' + 'step. '.repeat(500) }), env), null);
  const row = run(JSON.stringify({ session_id: 'r1', prompt: 'Yes, option A' }), env);
  assert.equal(row.text, 'Yes, option A');
  assert.deepEqual(OV.ownerRows([row]).map((r) => r.text), ['Yes, option A']);
});

test('ownerRows cleans rows saved before the filter (v1) without dropping owner replies', () => {
  const row = (at, text, surface = 'remote_trigger') => ({ v: 1, sessionId: 's', at, surface, text });
  const kept = OV.ownerRows([row('2026-12-10T02:00:00Z', 'Yes'), row('2026-12-10T01:00:00Z', 'Scheduled job text'), row('2026-12-10T03:00:00Z', '<relay from="x">y</relay>', 'cli')]);
  assert.deepEqual(kept.map((r) => r.text), ['Yes']);
});

test('humanWords: a long owner message pasting a scratch path is kept', () => {
  const long = 'This log is broken, please look: /tmp/claude-1000/x.log ' + 'detail '.repeat(100);
  assert.equal(OV.humanWords(long), long.trim());
});
