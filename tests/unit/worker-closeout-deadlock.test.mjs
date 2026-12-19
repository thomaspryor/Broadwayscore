// BRO-9640: a Stop gate must never demand work a PreToolUse guard forbids. Replays the 2026-12-19 18:33Z BRO-9589 sequence:
// PARTIAL REPORT-BACK, then [VE:RETROCOV] "Retro not on main, commit it and land it" against the after-report guard.
// WORKER_CLOSEOUT_DISABLE=1 restores the old guard, so every "green" assertion has a red twin below.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { run } from '../../scripts/lib/session-fanout-guards.mjs';
import { closeoutShape, closeoutWriteDecision, beforeReportDecision, afterReportMessage } from '../../scripts/lib/worker-closeout.mjs';
import { stopHookDecision } from '../../scripts/lib/retro-coverage-stop.mjs';
import { walkTranscript } from '../../scripts/lib/transcript-scan.mjs';

const TMPS = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wcd-')); TMPS.push(d); return d; };
after(() => { for (const d of TMPS) fs.rmSync(d, { recursive: true, force: true }); });
const SEND = 'mcp__claude-code-remote__send_message';
const RETRO = 'data/audit/session-retro.jsonl';
const LAND = 'git push origin HEAD:refs/heads/land/bro-9589-x';
const CLOSEOUT = `git add ${RETRO} && git commit -m "retro: BRO-9589 row" && ${LAND}`;

/** A worker transcript: [{tool, input, result?}] steps after the dispatch prompt; `user` steps are new turns. */
function transcript(steps) {
  const lines = [{ type: 'user', message: { role: 'user', content: 'Claim BRO-9589.\n\nBUDGET: 6h\nREPORT-BACK: send_message @parent "REPORT-BACK BRO-9589: ..."' } }];
  steps.forEach((s, n) => {
    if (s.user) { lines.push({ type: 'user', message: { role: 'user', content: s.user } }); return; }
    const id = `tu${n}`;
    lines.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: s.tool, input: s.input }] } });
    lines.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: s.result || 'ok', is_error: !!s.error }] } });
  });
  const p = path.join(tmp(), 't.jsonl');
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}
const bash = (command, result) => ({ tool: 'Bash', input: { command }, result });
// the session landed code, recorded its retro row, and never carried the row to main (the 18:33 shape)
const WORK = [
  { tool: 'Edit', input: { file_path: '/home/user/Broadwayscore/.claude/worktrees/w/scripts/lib/x.js', old_string: 'a', new_string: 'b' } },
  bash('git push origin HEAD:refs/heads/land/bro-9589-part2', 'landed'),
  bash('node scripts/lib/session-retro.js --check --record --no-action="short"', 'recorded row'),
];
const PARTIAL = { tool: SEND, input: { session_id: '@parent', message: 'REPORT-BACK BRO-9589: partial, part 2 landed, rest on the card' } };
const DONE = { tool: SEND, input: { session_id: '@parent', message: 'REPORT-BACK BRO-9589: done, landed' } };

/** A git checkout whose origin/main is the merge base; `extra` commits other work on the branch first. */
function repo(extra = false) {
  const root = tmp(); const o = path.join(root, 'o.git'); const w = path.join(root, 'w');
  const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: 'pipe' });
  g(root, 'init', '--bare', '-b', 'main', o); g(root, 'clone', o, w);
  fs.mkdirSync(path.join(w, 'data/audit'), { recursive: true }); fs.mkdirSync(path.join(w, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(w, RETRO), ''); fs.writeFileSync(path.join(w, 'scripts/a.js'), '1');
  g(w, 'add', '.'); g(w, 'commit', '-m', 'base'); g(w, 'push', 'origin', 'HEAD:main'); g(w, 'fetch', 'origin');
  if (extra) { fs.writeFileSync(path.join(w, 'scripts/a.js'), '2'); g(w, 'commit', '-am', 'work'); }
  return w;
}
const envFor = () => ({ CLAUDE_CODE_REMOTE: 'true', SESSION_FANOUT_STATE_DIR: tmp() });
const pre = (t, command, cwd, env = {}) => run('--after-report', { transcript_path: t, tool_name: 'Bash', tool_input: { command }, cwd }, { ...envFor(), ...env });
const denied = (r) => /"permissionDecision":"deny"/.test(r.stdout || '');

test('replay 2026-12-19: Stop demands the retro land, and the guard now lets that exact land through (red with the old guard)', async () => {
  const t = transcript([...WORK, PARTIAL]);
  const demand = stopHookDecision({ lastMessage: 'SAFE TO ARCHIVE — x', events: walkTranscript(t), env: { CLAUDE_CODE_REMOTE: 'true' } });
  assert.equal(demand.decision, 'block');
  assert.match(demand.reason, /never carried to main/, 'the Stop gate demands the commit and land');
  const cwd = repo();
  assert.ok(denied(await pre(t, CLOSEOUT, cwd, { WORKER_CLOSEOUT_DISABLE: '1' })), 'RED: the old guard refused it, the deadlock');
  const green = await pre(t, CLOSEOUT, cwd);
  assert.ok(!denied(green), 'GREEN: the close-out chain is allowed');
});

test('other work after the report is still refused, with exact next steps and no "a hook blocks"', async () => {
  const t = transcript([...WORK, PARTIAL]);
  const r = await pre(t, 'git add -A && git commit -m more', repo());
  assert.ok(denied(r));
  const msg = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
  assert.doesNotMatch(msg, /a hook blocks/i);
  assert.match(msg, /SAFE TO ARCHIVE/);
  assert.match(msg, /session-retro\.js --check --record/);
  assert.match(msg, /Do not end with KEEP OPEN/);
  assert.ok(denied(await run('--after-report', { transcript_path: t, tool_name: 'Edit', tool_input: { file_path: '/x/scripts/y.js' }, cwd: repo() }, envFor())));
});

test('the exemption stops when the branch carries other work, or once the close-out is already on main', async () => {
  const t = transcript([...WORK, PARTIAL]);
  assert.ok(denied(await pre(t, LAND, repo(true))), 'a land push would carry the scripts/a.js commit');
  const landed = transcript([...WORK, bash(`git add ${RETRO}`), bash('git commit -m "retro: row"'), bash(LAND, 'landed'), PARTIAL]);
  assert.ok(denied(await pre(landed, CLOSEOUT, repo())), 'nothing owed: a further commit is post-report work');
});

test('Stop look-back: close-out writes done after the report are not "work"; an edit still is', async () => {
  const stop = (t) => run('--stop-hook', { transcript_path: t, last_assistant_message: 'KEEP OPEN' }, envFor());
  const ok = await stop(transcript([...WORK, PARTIAL, bash(CLOSEOUT, 'landed')]));
  assert.equal(ok.code, 0);
  const bad = await stop(transcript([...WORK, PARTIAL, { tool: 'Edit', input: { file_path: '/x/scripts/y.js', old_string: 'a', new_string: 'b' } }]));
  assert.equal(bad.code, 2);
  assert.doesNotMatch(bad.stderr, /a hook blocks/i);
});

test('DONE path: a done report never starts the after-report guard, and a new parent message releases a partial one', async () => {
  assert.ok(!denied(await pre(transcript([...WORK, DONE]), CLOSEOUT, repo())));
  assert.ok(!denied(await pre(transcript([...WORK, PARTIAL, { user: 'continue please' }]), 'git commit -am x', repo())));
});

test('closeoutShape: only the close-out writes qualify', () => {
  const ok = [CLOSEOUT, `git add ${RETRO} && git commit -m "retro -> landed, see <name>"`, "git commit -m 'a $(b) `c`'", `git add ${RETRO} data/audit/claude-session-cost.jsonl`, 'node scripts/lib/session-retro.js --check --record', 'node scripts/record-claude-session-cost.js --from-json=/tmp/x.json --cards=BRO-1 && git status'];
  for (const c of ok) assert.ok(closeoutShape(c).ok, c);
  const bad = ['git add -A', 'git add .', 'git add scripts/a.js', 'git commit -am x', 'git commit --amend -m x', 'git commit -F msg', 'git push origin +HEAD:refs/heads/land/x', 'git push --force origin HEAD:refs/heads/land/x', 'git push origin HEAD:main', 'git push origin HEAD:refs/heads/land/x; rm -rf data', `git add ${RETRO} && sed -i s/a/b/ scripts/a.js`, 'echo $(git push origin HEAD:refs/heads/land/x)', 'node scripts/other.js', 'git status', 'git commit -m x scripts/a.js', 'git -C /other push origin HEAD:refs/heads/land/x', 'git -c core.sshCommand=x push origin HEAD:refs/heads/land/x', `cd /other && git add ${RETRO}`, 'env FOO=1 git push origin HEAD:refs/heads/land/x', 'git branch -D main && git add data/audit/session-retro.jsonl', 'git diff --output=scripts/a.js', 'node /tmp/x/scripts/lib/session-retro.js', 'node --require=/tmp/x.js scripts/lib/session-retro.js', "git 'commit' -am x", 'git commit -m x -n'];
  for (const c of bad) assert.ok(!closeoutShape(c).ok, c);
});

test('closeoutWriteDecision needs the close-out owed and a clean index and branch', () => {
  const base = { command: CLOSEOUT, owed: true, stagedFiles: [], branchFiles: [] };
  assert.ok(closeoutWriteDecision(base).allow);
  assert.ok(!closeoutWriteDecision({ ...base, owed: false }).allow);
  assert.ok(!closeoutWriteDecision({ ...base, stagedFiles: ['scripts/a.js'] }).allow);
  assert.ok(!closeoutWriteDecision({ ...base, branchFiles: ['scripts/a.js'] }).allow);
  assert.ok(!closeoutWriteDecision({ ...base, stagedFiles: null }).allow, 'unknown facts deny');
});

test('before-report: advisory by default (context, no deny), block when armed, silent when nothing is owed', async () => {
  assert.equal(beforeReportDecision({ owed: true, message: 'm' }).decision, 'advise');
  assert.equal(beforeReportDecision({ owed: true, message: 'm', mode: 'block' }).decision, 'block');
  assert.equal(beforeReportDecision({ owed: false, message: 'm', mode: 'block' }).decision, 'allow');
  const t = transcript(WORK);
  const input = { transcript_path: t, tool_name: SEND, tool_input: PARTIAL.input };
  const adv = await run('--before-report', input, envFor());
  assert.ok(!denied(adv));
  assert.match(adv.stdout, /Before reporting PARTIAL\/BLOCKED, land your close-out/);
  assert.ok(denied(await run('--before-report', input, { ...envFor(), CLOSEOUT_BEFORE_REPORT_MODE: 'block' })));
});

test('wording: the stopped message tells the worker what to do and never says a hook blocks it', () => {
  for (const owed of [true, false]) {
    const m = afterReportMessage({ card: 'BRO-9589', work: ['bash'], pending: true, owed });
    assert.doesNotMatch(m, /a hook blocks|until the parent or the owner sends a new message/i);
    assert.match(m, /SAFE TO ARCHIVE/);
  }
});

test('review fixes: a done report gets no closeout advice (the unread guard stays the only gate); a reverted code commit still blocks the push', async () => {
  const w = repo();
  const g = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: w, stdio: 'pipe' });
  fs.writeFileSync(path.join(w, 'scripts/a.js'), '2'); g('commit', '-am', 'code'); fs.writeFileSync(path.join(w, 'scripts/a.js'), '1'); g('commit', '-am', 'revert');
  assert.equal(execFileSync('git', ['diff', '--name-only', 'origin/main..HEAD'], { cwd: w }).toString().trim(), '', 'the net diff is empty');
  const t = transcript([...WORK, PARTIAL]);
  assert.ok(denied(await pre(t, LAND, w)), 'the per-commit file list still sees scripts/a.js');
  // a done report takes the unchanged BRO-8544 unread path: the closeout advisory only applies to PARTIAL/BLOCKED reports
  const doneAdvice = await run('--before-report', { transcript_path: transcript([...WORK]), tool_name: SEND, tool_input: DONE.input }, envFor());
  assert.ok(!/additionalContext/.test(doneAdvice.stdout || ''));
});

test('review fixes: quote-aware parsing, and a landed (rebased) commit does not block the close-out push', async () => {
  for (const c of [`node scripts/lib/session-retro.js "don't $(touch x) 'y'"`, `git commit -m "a\\"" > evil.js "b"`, `git add ${RETRO} && git commit -m "can't $(x) won't"`]) assert.ok(!closeoutShape(c).ok, c);
  const w = repo(true); // scripts/a.js changed on the branch
  const g = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: w, stdio: 'pipe' });
  const work = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: w }).toString().trim();
  const t = transcript([...WORK, PARTIAL]);
  assert.ok(denied(await pre(t, LAND, w)), 'unlanded work rides the push: denied');
  // land.yml rebases the commit to a new sha on main; the worker's branch still holds the original
  g('checkout', '-q', '-b', 'landed', 'origin/main'); g('cherry-pick', work); g('push', '-q', 'origin', 'landed:main'); g('checkout', '-q', '-');
  assert.ok(!denied(await pre(t, LAND, w)), 'a patch-equivalent commit already on main no longer counts as carried work');
});

test('review fixes: SESSION_FANOUT_UNREAD_DISABLE does not turn off the close-out advisory', async () => {
  const r = await run('--before-report', { transcript_path: transcript(WORK), tool_name: SEND, tool_input: PARTIAL.input }, { ...envFor(), SESSION_FANOUT_UNREAD_DISABLE: '1' });
  assert.match(r.stdout || '', /land your close-out/);
});
