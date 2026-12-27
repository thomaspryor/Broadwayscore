// BRO-10034: the owner's own questions are asked before a project thread tells him something is done.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claimsDone, sessionLog, parseReview, priorState, decide, digest, turnId, MAX_BLOCKS } from './thread-done-claim-review.mjs';
import { walkTranscript } from './transcript-scan.mjs';
import { createRequire } from 'node:module';

const { makeTmpDir } = createRequire(import.meta.url)('./tmpdir-for-tests.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = path.join(ROOT, '.claude', 'hooks', 'worktree-enforce.sh');
const tmp = () => makeTmpDir(after, 'done-claim-');
const wake = (id, text = 'please add it') => ({ type: 'user', uuid: id, timestamp: '2026-12-26T20:00:00Z', message: { role: 'user', content: `<wake reason="mention"><message>${text}</message></wake>` } });
const call = (id, name, input) => ({ type: 'assistant', uuid: `a-${id}`, timestamp: '2026-12-26T20:01:00Z', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, content, isError = false) => ({ type: 'user', uuid: `r-${id}`, timestamp: '2026-12-26T20:01:01Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });
const save = (records) => { const p = path.join(tmp(), 't.jsonl'); fs.writeFileSync(p, records.map((r) => JSON.stringify(r)).join('\n')); return p; };
const LIVE = 'The Hamilton UK tour is live, with a score of 89 from 12 reviews.';
const MISS = { problems: [{ item: 'UK tour page', kind: 'gap', cause: 'a rule rejects UK tours', rule_bypassed: 'yes', others: 'none', miss: true, owner_would_ask: 'What about the other UK tours?', do_now: 'Count reviewed UK tours the rule rejected.' }] };
const OK = { problems: [{ item: 'UK tour page', kind: 'gap', cause: 'a rule', others: '44 found', miss: false }] };
const reply = (body, seen = []) => async (url, init) => { seen.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(body) }, finish_reason: 'stop' }] }) }; };
const post = (transcript, text, extra = {}) => ({ session_id: 's1', transcript_path: transcript, tool_name: 'mcp__hearthbot__post_message', tool_input: { text, update_type: 'ready' }, ...extra });
const envFor = (dir) => ({ OPENAI_API_KEY: 'x', THREAD_DONE_CLAIM_LOG_DIR: path.join(dir, 'log'), HOME: dir });

test('real messages that tell the owner something is done are claims', () => {
  for (const t of [LIVE, '**The Hamilton UK tour is live**, with a score of 89.', 'All 21 quiet cards are cleared (14 closed), and the two causes are fixed.', 'Announced early closings now update by themselves too.',
    'The app update is out, so everything you asked for here is live.', 'Both changes are out in the app.', 'All three fixes that older models gave up on are live.', 'I also cleared 49 old open reports.', 'That bug has been fixed.', "It's now working again.", 'Fixed.', '**Fixed:** the digest wait time.', 'Done.', 'We fixed the two causes.', 'Added 3 missing tours.', 'The page is up on the site.', 'It repaired all 40.', 'I updated all 40 show pages.', 'The score has been updated.', 'I removed the duplicate review.', 'The wrong score is gone.', 'Hamilton now has its poster.', 'The broken links are sorted.', 'The issue has been addressed.', 'It is fixed; what else?']) assert.equal(claimsDone(t), true, t);
});

test('progress, questions and quoted copy are not claims', () => {
  for (const t of ["Checking how UK tours get found, and which other big ones we're missing.", 'Is it fixed?', "I'll post the result here when the check ends.", 'The button should read "Your list is live".', 'Which of these two pictures do you like?', '']) assert.equal(claimsDone(t), false, t);
});

test('the log keeps a compaction summary, whatever comes before its first words', () => {
  const p = save([{ type: 'user', uuid: 'c', isCompactSummary: true, message: { content: '<artifact-content-authored-by-others/>\nNote.\nThis session is being continued from a previous conversation that ran out of context. Optional: other UK tours. <system-reminder>x</system-reminder>' } }]);
  assert.match(sessionLog(walkTranscript(p)), /EARLIER WORK \(summary\): This session is being continued.*other UK tours/);
});

test('private review text and reader mail never reach the reviewer, input or output', () => {
  const p = save([call('1', 'Bash', { command: 'cat data/review-texts/x.json' }), result('1', 'SECRET-REVIEW'), call('2', 'Write', { file_path: '/x/broadway-review-texts/a.json', content: 'SECRET-REVIEW' }),
    call('3', 'mcp__Gmail__create_draft', { body: 'SECRET-REVIEW' }), result('3', 'SECRET-REVIEW')]);
  const log = sessionLog(walkTranscript(p));
  assert.doesNotMatch(log, /SECRET-REVIEW/);
  assert.match(log, /content omitted/);
  const quote = 'a warm and generous evening that never quite finds the shape its fine cast deserves and yet sends you out into the night humming every tune twice over with a smile';
  const show = (name, input, out) => sessionLog(walkTranscript(save([call('9', name, input), result('9', out)])));
  // An innocent command can still print a private field, a review or reader details.
  assert.doesNotMatch(show('Bash', { command: 'node x.js' }, '{"fullText":"SECRET-REVIEW"}'), /SECRET-REVIEW/);
  assert.doesNotMatch(show('Bash', { command: 'head -c 300 hamilton-2015/nytimes--x.json' }, `{"q":"${quote}"}`), /generous evening/);
  const wrapped = `In 2015 — ${quote.replace(/ (?=\S+ \S+ \S+ \S+ \S+(?: |$))/, '\n')} for 90 minutes`.replace(/evening that/, 'evening\nthat');
  assert.doesNotMatch(show('Bash', { command: 'node x.js' }, wrapped), /generous/);
  assert.doesNotMatch(show('mcp__Supabase__execute_sql', { query: 'select name, message from contacts' }, '[{"name":"Jane Reader","message":"please call"}]'), /Jane|please call/);
  assert.doesNotMatch(show('Bash', { command: 'x' }, `${'a'.repeat(235)} jane.doe@example.com ${'b '.repeat(400)}`), /jane\.doe/);
});

test('a base64 screenshot in the transcript does not stall the hook', () => {
  const started = process.hrtime.bigint();
  sessionLog(walkTranscript(save([call('1', 'Bash', { command: 'shot' }), result('1', 'z'.repeat(200000))])));
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 3000);
});

test('a count or a closing line about private data still counts as evidence', () => {
  const log = sessionLog(walkTranscript(save([call('1', 'Bash', { command: 'grep -L criticName data/review-texts/*/*.json | wc -l' }), result('1', '44\n'),
    call('2', 'Bash', { command: `node scripts/linear-brain.js update BRO-1 --comment "${'long story '.repeat(200)}\nCOUSINS: 44 of 44 review-texts files fixed"` }), result('2', 'ok')])));
  assert.match(log, /grep -L criticName[\s\S]*44/);
  assert.match(log, /COUSINS: 44 of 44 review-texts files fixed/);
});

test('a search or a ticket made with any tool counts as evidence; chatter does not', () => {
  const log = sessionLog(walkTranscript(save([call('1', 'Grep', { pattern: 'uk-tour' }), result('1', '44 matches'), call('2', 'mcp__Linear__CreateIssue', { title: 'Other UK tours' }), result('2', 'BRO-1'),
    call('3', 'Read', { file_path: '/x/shows.json' }), result('3', 'file body'), call('4', 'mcp__hearthbot__react', { emoji: 'eyes' })])));
  assert.match(log, /Grep:.*uk-tour[\s\S]*44 matches[\s\S]*Other UK tours[\s\S]*shows\.json/);
  assert.doesNotMatch(log, /file body|emoji/);
});

test('the answers in a long closing comment, and the newest part of a long summary, reach the reviewer', () => {
  const long = `node scripts/linear-brain.js update BRO-1 --comment "${'x'.repeat(3000)} COUSINS: all outlets share the one rule. ${'y'.repeat(1500)}"`;
  assert.match(sessionLog(walkTranscript(save([call('1', 'Bash', { command: long })]))), /COUSINS: all outlets share the one rule/);
  const sum = { type: 'user', uuid: 'c', isCompactSummary: true, message: { content: `This session is being continued from a previous conversation. ${'z'.repeat(40000)} NEWEST` } };
  assert.match(sessionLog(walkTranscript(save([sum]))), /NEWEST/);
});

test('only faults and gaps marked as a miss, with a question, count', () => {
  assert.equal(parseReview(JSON.stringify(MISS)).misses.length, 1);
  assert.equal(parseReview(JSON.stringify(OK)).misses.length, 0);
  assert.equal(parseReview(JSON.stringify({ problems: [{ ...MISS.problems[0], kind: 'new' }] })).misses.length, 0);
  assert.equal(parseReview(JSON.stringify({ problems: [{ item: 'x', kind: 'other', miss: true }] })).misses.length, 1);
  assert.ok(parseReview('nope').error);
  assert.ok(parseReview('{}').error);
});

test('a miss refuses the message, the questions carry over, and a turn is never held more than MAX_BLOCKS times', async () => {
  const dir = tmp(); const env = envFor(dir); const seen = [];
  const t = save([wake('w1')]);
  for (let i = 0; i < MAX_BLOCKS; i++) {
    const r = await decide({ input: post(t, `${LIVE} try ${i}`), env, fetchImpl: reply(MISS, seen) });
    assert.match(r.block, /What about the other UK tours\?/);
    assert.match(r.block, /Count reviewed UK tours/);
  }
  assert.doesNotMatch(seen[0].messages[1].content, /EARLIER QUESTIONS/);
  assert.match(seen[1].messages[1].content, /EARLIER QUESTIONS[\s\S]*What about the other UK tours\?/);
  const through = await decide({ input: post(t, LIVE), env, fetchImpl: reply(MISS, seen) });
  assert.deepEqual([through.block, through.outcome, seen.length], [null, 'let-through', MAX_BLOCKS]);
  // A new turn gets its own budget, and still knows what was asked.
  const next = await decide({ input: post(save([wake('w1'), wake('w2')]), LIVE), env, fetchImpl: reply(MISS, seen) });
  assert.ok(next.block);
  assert.match(seen[seen.length - 1].messages[1].content, /EARLIER QUESTIONS/);
  const rows = fs.readFileSync(path.join(dir, 'log', 's1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(digest(rows), { reviewed: 3, ok: 0, blocked: 3, letThrough: 1, errors: 0 });
  assert.ok(!JSON.stringify(rows).includes('score of 89'), 'the log holds no message text');
});

test('an answered question is not carried on', () => {
  assert.deepEqual(priorState([{ outcome: 'blocked', turn: 'a', misses: [{ item: 'x', question: 'q' }] }, { outcome: 'ok', turn: 'a', misses: [] }], 'a').asked, []);
  assert.equal(turnId([wake('w1'), result('1', 'x')]), 'w1');
  assert.equal(turnId([]), 'start');
  assert.equal(turnId([wake('w1'), { type: 'attachment', uuid: 'q1', attachment: { type: 'queued_command', prompt: wake('x').message.content } }]), 'q1');
});

test('no claim costs nothing; every failure sends the message', async () => {
  const env = envFor(tmp()); const t = save([wake('w1')]); const seen = [];
  assert.equal((await decide({ input: post(t, 'Checking now.'), env, fetchImpl: reply(MISS, seen) })).outcome, 'no-claim');
  assert.equal(seen.length, 0);
  assert.equal((await decide({ input: post(t, LIVE), env: { ...env, OPENAI_API_KEY: '' }, fetchImpl: reply(MISS) })).block, null);
  assert.equal((await decide({ input: post(t, LIVE), env, fetchImpl: async () => { throw new Error('down'); } })).block, null);
  assert.equal((await decide({ input: post(t, LIVE), env, fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) })).block, null);
  assert.equal((await decide({ input: post('/no/such.jsonl', LIVE), env, fetchImpl: reply(OK) })).block, null);
  // No writable log: a refusal could not be counted, so none is made.
  const blocked = path.join(tmp(), 'file'); fs.writeFileSync(blocked, '');
  const r = await decide({ input: post(t, LIVE), env: { OPENAI_API_KEY: 'x', THREAD_DONE_CLAIM_LOG_DIR: path.join(blocked, 'x'), HOME: blocked }, fetchImpl: reply(MISS, seen) });
  assert.deepEqual([r.block, seen.length], [null, 0]);
});

// The real hook, the real script, a stand-in for the model on a local port.
test('the hook runs this review for thread posts, after the visual gate, and passes the refusal on', async () => {
  const { createServer } = await import('node:http');
  const server = createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(MISS) }, finish_reason: 'stop' }] })); });
  await new Promise((ok) => { server.listen(0, '127.0.0.1', ok); });
  const { port } = server.address();
  const dir = tmp(); const shim = path.join(dir, 'shim.mjs');
  fs.writeFileSync(shim, `const real = globalThis.fetch; globalThis.fetch = (u, i) => real(String(u).startsWith('https://api.openai.com') ? 'http://127.0.0.1:${port}/' : u, i);`);
  const { spawn } = await import('node:child_process');
  const run = (input, extra = {}) => new Promise((ok) => {
    const c = spawn('bash', [HOOK], { env: { ...process.env, ...envFor(dir), NODE_OPTIONS: `--import=${shim}`, CLAUDE_PROJECT_DIR: ROOT, CLAUDE_CODE_ENTRYPOINT: 'remote_projects', GEMINI_USAGE_LEDGER_PATH: path.join(dir, 'ledger.jsonl'), ...extra } });
    let err = ''; c.stderr.on('data', (d) => { err += d; }); c.on('close', (status) => ok({ status, stderr: err })); c.stdin.end(JSON.stringify(input));
  });
  try {
    const t = save([wake('w1')]);
    const r = await run(post(t, LIVE));
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /What about the other UK tours\?/);
    assert.equal((await run(post(t, 'Checking now.'))).status, 0);
    assert.equal((await run(post(t, LIVE), { CLAUDE_CODE_ENTRYPOINT: 'cli' })).status, 0);
    assert.equal((await run(post(t, LIVE), { THREAD_DONE_CLAIM_REVIEW_DISABLED: '1' })).status, 0);
    // The visual gate still refuses first.
    const img = path.join(dir, 'a.png'); fs.writeFileSync(img, 'x');
    const v = await run(post(t, LIVE, { tool_input: { text: LIVE, attached_outputs: [{ kind: 'file', ref: img }] } }));
    assert.equal(v.status, 2); assert.match(v.stderr, /visual-show gate/);
  } finally { server.close(); }
});

test('the digest of an empty folder is zeros', () => {
  const r = spawnSync('node', [path.join(ROOT, 'scripts/lib/thread-done-claim-review.mjs'), '--digest'], { env: { ...process.env, THREAD_DONE_CLAIM_LOG_DIR: path.join(tmp(), 'none') }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout), { sessions: 0, reviewed: 0, ok: 0, blocked: 0, letThrough: 0, errors: 0 });
});
