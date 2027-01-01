// BRO-10044: `git commit … && git push … land/x` is checked by git's own pre-push hook, on the real commit, instead of
// being refused before it runs. Real temp repos, the real scripts/hooks/pre-push and the real PreToolUse wrapper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePushCommand, landPushTargets } from '../../scripts/lib/push-command.mjs';
import { runHook, atPushArmed, AT_PUSH_MARKER, AT_PUSH_NOTICE, HEAD_MOVED_BLOCK_MESSAGE } from '../../scripts/lib/land-preflight.mjs';
import { spawnSyncStdinFile } from '../helpers/spawn-stdin-file.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CLAUDE_CODE_REMOTE: 'false',
};
for (const k of Object.keys(ENV)) if (/^(LAND_|SHIP_CHECK_|SKEPTIC_|REVIEW_)/.test(k)) delete ENV[k];
const tmps = [];
test.after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
const raw = (cwd, cmd, env = {}) => spawnSync('bash', ['-c', cmd], { cwd, env: { ...ENV, ...env }, encoding: 'utf8' });
function sh(cwd, cmd) {
  const r = raw(cwd, cmd);
  if (r.status !== 0) throw new Error(`${cmd}\n${r.stdout}${r.stderr}`);
  return r.stdout.trim();
}
const QUIET = 'git config gc.auto 0 && git config gc.autoDetach false && git config maintenance.auto false';

/** A clone with main pushed, a worktree on `feat`, and the real hook active. scripts/lib is this checkout's, by symlink. */
function fixture({ armed = true } = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'land-at-push-'));
  tmps.push(top);
  sh(top, `git init -q --bare -b main origin.git && cd origin.git && ${QUIET} && git config receive.autogc false`);
  sh(top, `git init -q -b main work && cd work && ${QUIET} && git remote add origin "${path.join(top, 'origin.git')}"`);
  const d = path.join(top, 'work');
  fs.writeFileSync(path.join(d, 'f.txt'), 'a\nb\nc\nd\ne\n');
  fs.writeFileSync(path.join(d, '.gitignore'), '.claude/\nscripts/lib\n');
  fs.mkdirSync(path.join(d, 'scripts', 'hooks'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/hooks/pre-push'), path.join(d, 'scripts/hooks/pre-push'));
  fs.chmodSync(path.join(d, 'scripts/hooks/pre-push'), 0o755);
  sh(d, 'git add -A && git commit -qm init && git push -q origin main');
  const wt = path.join(d, '.claude', 'worktrees', 'w');
  sh(d, `git worktree add -q -b feat "${wt}" main`);
  fs.symlinkSync(path.join(ROOT, 'scripts/lib'), path.join(wt, 'scripts/lib'));
  if (armed) sh(d, 'git config core.hooksPath scripts/hooks');
  return { d, wt, origin: path.join(top, 'origin.git') };
}
const pre = (command, cwd, env = {}, extra = {}) => spawnSyncStdinFile('bash', [path.join(ROOT, '.claude/hooks/pre-push-land-preflight.sh')],
  { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd, ...extra }), cwd, env: { ...ENV, ...env }, encoding: 'utf8' });
const landed = (origin, ref = 'land/x') => raw(origin, `git rev-parse -q --verify refs/heads/${ref}`).stdout.trim();
const tickets = (d) => { try { return fs.readdirSync(path.join(d, '.git', 'land-preflight-tickets')); } catch { return []; } };
const PUSH = 'git push origin HEAD:refs/heads/land/x';
const CHAIN = `git commit -qam edit && ${PUSH}`;

test('a clean commit-and-push in one command runs, and is checked on the real commit', () => {
  const { d, wt, origin } = fixture();
  fs.appendFileSync(path.join(wt, 'f.txt'), 'new\n');
  const p = pre(CHAIN, wt);
  assert.equal(p.status, 0, p.stderr);
  assert.ok(p.stdout.includes('git pre-push hook'), 'the session is told the check moved to push time');
  assert.equal(tickets(d).length, 1);
  const r = raw(wt, CHAIN);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(landed(origin), sh(wt, 'git rev-parse HEAD'));
  const log = fs.readFileSync(path.join(d, '.claude/land-preflight.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.map((e) => e.event), ['deferred', 'allow'], 'the full preflight ran at push time');
  assert.equal(log[1].rebase, 'clean');
});

test('a chained commit land.yml would refuse is refused at push time: nothing reaches origin, a retry is refused too', () => {
  const { d, wt, origin } = fixture();
  sh(d, 'perl -pi -e "s/^c$/MAIN/" f.txt && git commit -qam main-edit && git push -q --no-verify origin main');
  sh(wt, 'perl -pi -e "s/^c$/FEAT/" f.txt');
  assert.equal(pre(CHAIN, wt).status, 0);
  const r = raw(wt, CHAIN);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /^=== PRE-PUSH BLOCKED: land preflight ===$/m);
  assert.match(r.stdout + r.stderr, /land rebase onto origin\/main conflicts/);
  assert.equal(landed(origin), '');
  assert.notEqual(raw(wt, `${PUSH} || ${PUSH}`).status, 0, 'a retry loop in the same command cannot outrun the check');
  assert.equal(landed(origin), '');
  // A separate push is judged by the PreToolUse hook, as always, and clears the ticket.
  assert.equal(pre(PUSH, wt).status, 2);
  assert.equal(tickets(d).length, 0);
});

test('without the push-time check in place the chain is refused before it runs, as before', () => {
  const { wt } = fixture({ armed: false });
  const v = runHook({ command: CHAIN, cwd: wt, env: ENV });
  assert.equal(v.decision, 'block');
  assert.equal(v.message, HEAD_MOVED_BLOCK_MESSAGE);
});

test('anything that could skip or swap the git hook keeps the refusal', () => {
  const { d, wt } = fixture();
  const decide = (command, env = {}) => runHook({ command, cwd: wt, env: { ...ENV, ...env } }).decision;
  assert.equal(decide(CHAIN), 'allow', 'control');
  for (const c of [
    `git commit -qam x && git push --no-verify origin HEAD:land/x`,
    `git commit -qam x && git -c core.hooksPath=/dev/null push origin HEAD:land/x`,
    `git commit -qam x && git -c core.hookspath=/dev/null push origin HEAD:land/x`,
    `git config core.hooksPath /dev/null; ${CHAIN}`,
    `GIT_CONFIG_COUNT=1 ${CHAIN}`,
    `git checkout old && ${CHAIN}`,
    `git stash && ${CHAIN}`,
    `git reset --hard HEAD~1 && ${CHAIN}`,
  ]) assert.equal(decide(c), 'block', c);
  for (const c of [`git merge origin/main && ${PUSH}`, `git reset --soft origin/main && ${CHAIN}`, `git reset --mixed origin/main && ${CHAIN}`]) assert.equal(decide(c), 'allow', c);
  assert.equal(decide(CHAIN, { LAND_PREFLIGHT_AT_PUSH_DISABLE: '1' }), 'block', 'kill switch');
  // An older hook (no marker) or an older land-preflight.mjs would not run the check.
  const hook = path.join(wt, 'scripts/hooks/pre-push');
  const text = fs.readFileSync(hook, 'utf8');
  fs.writeFileSync(hook, text.replaceAll(AT_PUSH_MARKER, 'gone'));
  assert.equal(decide(CHAIN), 'block', 'hook without the marker');
  fs.writeFileSync(hook, text);
  fs.chmodSync(hook, 0o644);
  assert.equal(decide(CHAIN), 'block', 'hook not executable');
  fs.chmodSync(hook, 0o755);
  assert.equal(decide(CHAIN), 'allow', 'control again');
  fs.rmSync(path.join(wt, 'scripts/lib'));
  assert.match(atPushArmed({ root: wt, command: CHAIN, push: parsePushCommand(CHAIN)[0], env: ENV }).reason, /not armed/);
  assert.ok(d);
});

test('a push with no ticket is not checked twice', () => {
  const { d, wt, origin } = fixture();
  sh(d, 'perl -pi -e "s/^c$/MAIN/" f.txt && git commit -qam main-edit && git push -q --no-verify origin main');
  sh(wt, 'perl -pi -e "s/^c$/FEAT/" f.txt && git commit -qam feat');
  // Conflicts with main, so a second check would refuse it. Bots and already-judged pushes must not pay for one.
  sh(wt, PUSH);
  assert.ok(landed(origin));
});

test('code written, committed and pushed in one unreviewed command is refused by the review gate at push time', () => {
  const { wt, origin } = fixture();
  const transcript = path.join(wt, '..', 't.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: 'please fix it' } }) + '\n');
  const chain = `seq 60 | sed 's/^/\\/\\/ /' > scripts/new.mjs && git add scripts/new.mjs && git commit -qm x && ${PUSH}`;
  // Before it runs there is no code to see, so the PreToolUse review gate has nothing to refuse.
  const p = pre(chain, wt, { CLAUDE_CODE_REMOTE: 'true' }, { transcript_path: transcript });
  assert.equal(p.status, 0, p.stderr);
  // The command cannot switch the gate off for itself: gate settings come from the hook's environment.
  const r = raw(wt, `export CLAUDE_CODE_REMOTE=false SHIP_CHECK_LAND_GATE_DISABLE=1; ${chain}`);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /LAND BLOCKED \(BRO-5359\)/);
  assert.equal(landed(origin), '');
});

test('a check that gives no verdict lets the push through but says it was not checked', () => {
  const { wt, origin } = fixture();
  fs.appendFileSync(path.join(wt, 'f.txt'), 'new\n');
  assert.equal(pre(CHAIN, wt).status, 0);
  fs.rmSync(path.join(wt, 'scripts/lib'));
  fs.mkdirSync(path.join(wt, 'scripts/lib'));
  for (const f of fs.readdirSync(path.join(ROOT, 'scripts/lib'))) if (f !== 'land-preflight.mjs') fs.symlinkSync(path.join(ROOT, 'scripts/lib', f), path.join(wt, 'scripts/lib', f));
  fs.writeFileSync(path.join(wt, 'scripts/lib/land-preflight.mjs'), 'process.exit(124);\n'); // what `timeout` returns
  const r = raw(wt, CHAIN);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /no verdict at push time \(exit 124\), so this push was NOT checked/);
  assert.ok(landed(origin));
});

test('parser: headMoves lists the earlier HEAD-moving commands with their flags', () => {
  const t = landPushTargets('git fetch && git reset --soft origin/main && git commit -m "x" && git push origin HEAD:land/x')[0].push;
  assert.deepEqual(t.headMoves, [{ sub: 'reset', args: ['--soft', 'origin/main'] }, { sub: 'commit', args: ['-m', 'x'] }]);
  assert.deepEqual(parsePushCommand('git push origin HEAD:land/x && git commit -m y')[0].headMoves, []);
  assert.match(AT_PUSH_NOTICE, /nothing is pushed/);
});
