// BRO-5221: cloud sessions that start in /home/user (multi-repo, or a create_session
// with a misspelled source_url) loaded none of this repo's hooks, and the misspelled
// kind none of its commands. scripts/install-home-claude-config.js wires them into
// <target>/.claude; this drives the real installer, the real generated commands, the
// real runner and real hooks (CLAUDE.md §15).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSyncStdinFile } from '../../tests/helpers/spawn-stdin-file.mjs';

const require = createRequire(import.meta.url);
// Results must not depend on the session running the tests: a project thread sets this (BRO-9168).
delete process.env.CLAUDE_CODE_ENTRYPOINT;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALLER = path.join(REPO_ROOT, 'scripts', 'install-home-claude-config.js');
const { buildSettings, MARK_KEY } = require(INSTALLER);

// realpath: macOS tmpdir is a /var symlink; git and the installer report /private/var.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bro-5221-home-')));
const fakeHome = path.join(scratch, 'root');   // $HOME: no ~/.claude/hooks, so repo hooks never self-skip
fs.mkdirSync(fakeHome);
test.after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

// A /home/user stand-in: this checkout under a lowercase name (the misspelled-URL
// shape) plus another git repo, like the app checkout.
function makeTarget(name) {
  const target = path.join(scratch, name);
  fs.mkdirSync(target);
  fs.symlinkSync(REPO_ROOT, path.join(target, 'broadwayscore'));
  const other = path.join(target, 'OtherApp');
  fs.mkdirSync(path.join(other, 'scripts'), { recursive: true });
  spawnSync('git', ['init', '-q', other]);
  return { target, other };
}

const run = (args, env = {}) => spawnSync('node', [INSTALLER, ...args], {
  encoding: 'utf8', env: { ...process.env, HOME: fakeHome, CLAUDE_CODE_REMOTE: '', ...env },
});

// Run one generated hook command the way Claude Code does: bash -c, cwd = session cwd.
function runGenerated(settings, event, hookName, payload, cwd) {
  const h = settings.hooks[event].flatMap((g) => g.hooks).find((x) => x.command.includes(` ${hookName};`));
  assert.ok(h, `${event}:${hookName} is wired`);
  return spawnSyncStdinFile('bash', ['-c', h.command], {
    cwd, input: JSON.stringify({ hook_event_name: event, cwd, ...payload }), encoding: 'utf8', timeout: 30000,
    env: { ...process.env, HOME: fakeHome, CLAUDE_PROJECT_DIR: '' },
  });
}

test('every hook in .claude/settings.json is wired, with its event, matcher and timeout', () => {
  const repo = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'));
  const expected = [];
  for (const [ev, groups] of Object.entries(repo.hooks)) {
    for (const g of groups) for (const h of g.hooks) {
      const m = /\.claude\/hooks\/([\w.-]+\.sh)/.exec(h.command);
      if (m) expected.push(`${ev}|${g.matcher ?? ''}|${m[1]}|${h.timeout ?? ''}`);
    }
  }
  const { settings, wired } = buildSettings(repo, '/home/user');
  const got = [];
  for (const [ev, groups] of Object.entries(settings.hooks)) {
    for (const g of groups) for (const h of g.hooks) got.push(`${ev}|${g.matcher ?? ''}|${/ ([\w.-]+\.sh);/.exec(h.command)[1]}|${h.timeout ?? ''}`);
  }
  assert.deepEqual(got.sort(), expected.sort());
  assert.ok(wired.includes('Stop:verify-edits.sh'), 'the finish-chain Stop gate is wired');
  assert.ok(wired.some((w) => w.endsWith(':block-prompting-remote-tools.sh')), 'the create_session URL guard is wired');
});

test('install writes settings + command/skill links; --check passes; re-install is a no-op', () => {
  const { target } = makeTarget('t-install');
  const r = run(['--target', target]);
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(fs.readFileSync(path.join(target, '.claude', 'settings.json'), 'utf8'));
  assert.ok(s[MARK_KEY]);
  for (const name of ['commands', 'skills', 'agents']) {
    assert.equal(fs.readlinkSync(path.join(target, '.claude', name)), path.join(REPO_ROOT, '.claude', name));
  }
  assert.ok(fs.existsSync(path.join(target, '.claude', 'commands', 'what-else.md')), '/what-else reachable');
  assert.ok(fs.existsSync(path.join(target, '.claude', 'commands', 'wrap-up.md')), '/wrap-up reachable');
  assert.ok(fs.existsSync(path.join(target, '.claude', 'agents', 'review-panelist.md')), 'review-panelist agent reachable (ship-check reviewers)');
  const mtime = fs.statSync(path.join(target, '.claude', 'settings.json')).mtimeMs;
  assert.equal(run(['--target', target]).status, 0);
  assert.equal(fs.statSync(path.join(target, '.claude', 'settings.json')).mtimeMs, mtime, 'unchanged output is not rewritten');
  assert.equal(run(['--target', target, '--check']).status, 0);
});

test('generated PreToolUse command reaches the real hook from a non-repo cwd: misspelled create_session is denied', () => {
  const { target } = makeTarget('t-guard');
  assert.equal(run(['--target', target]).status, 0);
  const s = JSON.parse(fs.readFileSync(path.join(target, '.claude', 'settings.json'), 'utf8'));
  const deny = runGenerated(s, 'PreToolUse', 'block-prompting-remote-tools.sh', {
    tool_name: 'mcp__claude-code-remote__create_session',
    tool_input: { source_url: 'https://github.com/thomaspryor/broadwayscore', prompt: 'x', model: 'claude-sonnet-5-5' },
  }, target);
  assert.equal(deny.status, 0, deny.stderr);
  assert.match(deny.stdout, /"permissionDecision":\s*"deny"/, `got: ${deny.stdout}`);
  const ok = runGenerated(s, 'PreToolUse', 'block-prompting-remote-tools.sh', {
    tool_name: 'mcp__claude-code-remote__create_session',
    tool_input: { source_url: 'https://github.com/thomaspryor/Broadwayscore', prompt: 'x\nBUDGET: 6h\nREPORT-BACK: tell @parent', model: 'claude-sonnet-5-5' },
  }, target);
  assert.doesNotMatch(ok.stdout, /deny/, 'the canonical URL passes');
});

test('tool hooks skip work in another repo (the app keeps its main-only workflow)', () => {
  const { target, other } = makeTarget('t-scope');
  assert.equal(run(['--target', target]).status, 0);
  const s = JSON.parse(fs.readFileSync(path.join(target, '.claude', 'settings.json'), 'utf8'));
  // Give the other repo a copy of the hook so the hook alone WOULD block there (BRO-9156 skips a
  // repo without it): the runner's own repo scoping is then the only thing that can skip it.
  fs.mkdirSync(path.join(other, '.claude', 'hooks'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, '.claude', 'hooks', 'worktree-enforce.sh'), path.join(other, '.claude', 'hooks', 'worktree-enforce.sh'));
  const direct = spawnSyncStdinFile('bash', [path.join(REPO_ROOT, '.claude', 'hooks', 'worktree-enforce.sh')], {
    cwd: other, encoding: 'utf8',
    input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path.join(other, 'scripts', 'x.js') } }),
    env: { ...process.env, HOME: fakeHome },
  });
  assert.equal(direct.status, 2, 'control: the hook itself would block this edit');
  const viaRunner = runGenerated(s, 'PreToolUse', 'worktree-enforce.sh',
    { tool_name: 'Write', tool_input: { file_path: path.join(other, 'scripts', 'x.js') } }, target);
  assert.equal(viaRunner.status, 0, `skipped for another repo; stderr: ${viaRunner.stderr}`);
  const bashOther = runGenerated(s, 'PreToolUse', 'worktree-enforce.sh',
    { tool_name: 'Bash', tool_input: { command: `cd ${other} && echo hi > scripts/y.js` } }, target);
  assert.equal(bashOther.status, 0, `a Bash command that cds into another repo is skipped; stderr: ${bashOther.stderr}`);
});

test('refuses $HOME as target, a hand-written settings.json, and a real commands dir', () => {
  const home = run(['--target', fakeHome]);
  assert.equal(home.status, 2);
  assert.match(home.stderr, /is \$HOME/);

  const { target } = makeTarget('t-foreign');
  fs.mkdirSync(path.join(target, '.claude'));
  fs.writeFileSync(path.join(target, '.claude', 'settings.json'), '{"hooks":{}}');
  const foreign = run(['--target', target]);
  assert.equal(foreign.status, 2);
  assert.match(foreign.stderr, /not written by this script/);

  const { target: t2 } = makeTarget('t-realdir');
  fs.mkdirSync(path.join(t2, '.claude', 'commands'), { recursive: true });
  const realdir = run(['--target', t2]);
  assert.equal(realdir.status, 2);
  assert.match(realdir.stderr, /not a symlink/);

  const { target: t3 } = makeTarget('t-realagents');
  fs.mkdirSync(path.join(t3, '.claude', 'agents'), { recursive: true });
  const realAgents = run(['--target', t3]);
  assert.equal(realAgents.status, 2);
  assert.match(realAgents.stderr, /agents exists and is not a symlink/);
});

test('--check reports drift; --uninstall removes only what it installed', () => {
  const { target } = makeTarget('t-drift');
  assert.equal(run(['--target', target, '--check']).status, 1, 'nothing installed yet');
  assert.equal(run(['--target', target]).status, 0);
  const p = path.join(target, '.claude', 'settings.json');
  const s = JSON.parse(fs.readFileSync(p, 'utf8'));
  delete s.hooks.Stop;
  fs.writeFileSync(p, JSON.stringify(s));
  const d = run(['--target', target, '--check']);
  assert.equal(d.status, 1);
  assert.match(d.stdout, /DRIFT/);
  assert.equal(run(['--target', target, '--uninstall']).status, 0);
  assert.ok(!fs.existsSync(p));
  assert.ok(!fs.existsSync(path.join(target, '.claude', 'commands')));
  assert.ok(!fs.existsSync(path.join(target, '.claude', 'agents')), 'agents link removed too');
  assert.ok(fs.existsSync(path.join(REPO_ROOT, '.claude', 'commands', 'wrap-up.md')), 'the repo copy is untouched');
});

test('guards that are not repo-scoped still run when the work is in another repo (ship-check P1)', () => {
  const { target, other } = makeTarget('t-unscoped');
  assert.equal(run(['--target', target]).status, 0);
  const s = JSON.parse(fs.readFileSync(path.join(target, '.claude', 'settings.json'), 'utf8'));
  const resend = runGenerated(s, 'PreToolUse', 'block-resend-broadcasts.sh',
    { tool_name: 'Bash', tool_input: { command: `cd ${other} && curl -X POST https://api.resend.com/broadcasts/abc/send` } }, other);
  assert.ok(resend.status === 2 || /deny|BLOCK/i.test(resend.stdout + resend.stderr), `broadcast guard fired from the other repo; got ${resend.status} ${resend.stdout}${resend.stderr}`);
  const url = runGenerated(s, 'PreToolUse', 'block-prompting-remote-tools.sh', {
    tool_name: 'mcp__claude-code-remote__create_session',
    tool_input: { source_url: 'https://github.com/thomaspryor/broadwayscore', prompt: 'x' },
  }, other);
  assert.match(url.stdout, /"permissionDecision":\s*"deny"/, 'create_session guard fires with the cwd in another repo');
});

test('a relative Bash path from the non-repo home is not judged as a checkout file (ship-check P2)', () => {
  const { target } = makeTarget('t-relative');
  assert.equal(run(['--target', target]).status, 0);
  const s = JSON.parse(fs.readFileSync(path.join(target, '.claude', 'settings.json'), 'utf8'));
  const r = runGenerated(s, 'PreToolUse', 'worktree-enforce.sh',
    { tool_name: 'Bash', tool_input: { command: 'echo x > scripts/notes.js' } }, target);
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
});

test('--help prints usage and installs nothing', () => {
  const { target } = makeTarget('t-help');
  const r = run(['--help', '--target', target]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage/);
  assert.ok(!fs.existsSync(path.join(target, '.claude')), 'nothing written');
});

// BRO-6126: the owner's pasted setup line runs the installer with NO --target. In
// cloud the checkout is /home/user/Broadwayscore, so the default target is $HOME.
test('cloud one-liner: no --target, HOME = parent of the checkout, installs and --check passes', () => {
  const parent = path.dirname(REPO_ROOT);
  // The installer only writes under <HOME>/.claude; use a scratch copy of the layout
  // so the test never touches the real parent of this checkout.
  const cloudHome = path.join(scratch, 'home-user');
  const clone = path.join(cloudHome, 'Broadwayscore');
  fs.mkdirSync(path.join(clone, 'scripts', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(clone, '.claude'), { recursive: true });
  for (const f of ['install-home-claude-config.js']) fs.copyFileSync(path.join(REPO_ROOT, 'scripts', f), path.join(clone, 'scripts', f));
  fs.cpSync(path.join(REPO_ROOT, 'scripts', 'lib'), path.join(clone, 'scripts', 'lib'), { recursive: true });
  for (const f of ['settings.json', 'commands', 'skills', 'agents']) {
    if (fs.existsSync(path.join(REPO_ROOT, '.claude', f))) fs.symlinkSync(path.join(REPO_ROOT, '.claude', f), path.join(clone, '.claude', f));
  }
  assert.notEqual(parent, cloudHome);
  const cloudRun = (args, env = {}) => spawnSync('node', [path.join(clone, 'scripts', 'install-home-claude-config.js'), ...args], {
    encoding: 'utf8', env: { ...process.env, HOME: cloudHome, ...env },
  });
  // Without the flag (a Mac, even one with no user settings) $HOME stays refused.
  const local = cloudRun([], { CLAUDE_CODE_REMOTE: '' });
  assert.equal(local.status, 2);
  assert.ok(!fs.existsSync(path.join(cloudHome, '.claude', 'settings.json')));
  for (const env of [{ CLAUDE_CODE_REMOTE: 'true' }]) {
    const r = cloudRun([], env);
    assert.equal(r.status, 0, `install with env ${JSON.stringify(env)}: ${r.stderr}`);
    assert.ok(fs.existsSync(path.join(cloudHome, '.claude', 'settings.json')), 'hooks land in $HOME/.claude');
    const c = cloudRun(['--check'], env);
    assert.equal(c.status, 0, c.stdout + c.stderr);
    assert.equal(cloudRun(['--uninstall'], env).status, 0);
  }
});

// BRO-6126: with $HOME as the cloud target the generated hooks also load in a session
// whose cwd is this checkout, which already wires them: the runner must stay out.
test('runner does not re-run a hook for a session whose cwd is this checkout', () => {
  const runner = path.join(REPO_ROOT, '.claude', 'hooks', 'lib', 'home-hook-runner.sh');
  const call = (cwd) => spawnSyncStdinFile('bash', [runner, 'block-prompting-remote-tools.sh'], {
    cwd, encoding: 'utf8', timeout: 30000,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, tool_name: 'mcp__claude-code-remote__create_session',
      tool_input: { source_url: 'https://github.com/thomaspryor/broadwayscore', prompt: 'x', model: 'claude-sonnet-5-5' } }),
    env: { ...process.env, HOME: fakeHome, CLAUDE_PROJECT_DIR: '' },
  });
  assert.match(call(scratch).stdout, /"permissionDecision":\s*"deny"/, 'control: from a non-repo cwd the hook denies');
  const inRepo = call(REPO_ROOT);
  assert.equal(inRepo.status, 0);
  assert.equal(inRepo.stdout.trim(), '', 'no hook output: the runner deduped');
});

// 2026-11-08: a multi-repo session starts in /home/user (CLAUDE_PROJECT_DIR=/home/user)
// and loads only /home/user/.claude. Once it worked in a worktree of this repo the runner
// deduped on the cwd, so NO repo hook fired (a land push with a known rebase conflict went
// through). The session's project dir, not the cwd, says whether project settings run it.
test('runner dedupes on the session project dir, not the cwd', () => {
  const runner = path.join(REPO_ROOT, '.claude', 'hooks', 'lib', 'home-hook-runner.sh');
  const call = (cwd, projectDir) => spawnSyncStdinFile('bash', [runner, 'block-prompting-remote-tools.sh'], {
    cwd, encoding: 'utf8', timeout: 30000,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, tool_name: 'mcp__claude-code-remote__create_session',
      tool_input: { source_url: 'https://github.com/thomaspryor/broadwayscore', prompt: 'x', model: 'claude-sonnet-5-5' } }),
    env: { ...process.env, HOME: fakeHome, CLAUDE_PROJECT_DIR: projectDir },
  });
  const deny = /"permissionDecision":\s*"deny"/;
  assert.match(call(REPO_ROOT, scratch).stdout, deny, 'session started outside the repo, cwd in the repo: the hook runs');
  assert.equal(call(REPO_ROOT, REPO_ROOT).stdout.trim(), '', 'session started in the repo: project settings run it, deduped');
  const { other } = makeTarget('t-cpd');
  assert.equal(call(other, REPO_ROOT).stdout.trim(), '', 'session started in the repo, cwd in another repo: still deduped (no double fire)');
});

// The saved cloud setup creates autoMode settings before invoking this installer.
test('explicit adoption preserves hookless owner settings through install, check, reinstall and uninstall', () => {
  const { target } = makeTarget('t-adopt');
  const file = path.join(target, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file));
  const original = { autoMode: { soft_deny: ['$defaults', 'no force push'] }, permissions: { deny: ['Bash(rm:*)'] } };
  fs.writeFileSync(file, JSON.stringify(original));
  assert.equal(run(['--target', target]).status, 2);
  assert.equal(run(['--target', target, '--adopt-hookless-settings']).status, 0);
  const installed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(installed.autoMode, original.autoMode);
  assert.deepEqual(installed.permissions.deny, original.permissions.deny, 'the owner deny rule survives');
  assert.ok(installed.permissions.allow.includes('mcp__Linear'), 'the repo allow rules are added beside it (BRO-7526)');
  assert.ok(Object.keys(installed.hooks).length > 0);
  assert.equal(run(['--target', target, '--check']).status, 0);
  assert.equal(run(['--target', target]).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), installed);
  assert.equal(run(['--target', target, '--uninstall']).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), original);
});

test('adoption refuses existing hooks, foreign ownership, malformed JSON and arrays without changing them', () => {
  for (const [i, raw] of ['{"hooks":{}}', '{"_generatedBy":"someone else"}', '{broken', '[]'].entries()) {
    const { target } = makeTarget('t-adopt-refuse-' + i);
    const file = path.join(target, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, raw);
    assert.equal(run(['--target', target, '--adopt-hookless-settings']).status, 2);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
});

test('the context window and effort default reach multi-repo sessions (BRO-6684)', () => {
  const real = JSON.parse(fs.readFileSync(path.join(path.dirname(INSTALLER), '..', '.claude', 'settings.json'), 'utf8'));
  const { settings } = buildSettings(real, '/home/user');
  assert.deepEqual(settings.env, real.env);
  assert.equal(settings.effortLevel, real.effortLevel);
  assert.ok(settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'the repo sets an autocompact window');
  assert.equal(buildSettings({ hooks: {} }, '/home/user').settings.env, undefined, 'absent keys are not invented');
});

test('an owner env entry and effort level survive re-runs and uninstall (BRO-6684)', () => {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'home-spend-'));
  fs.mkdirSync(path.join(t, '.claude'));
  const file = path.join(t, '.claude', 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ env: { FOO: '1' }, effortLevel: 'high' }));
  const run = (...a) => spawnSync(process.execPath, [INSTALLER, '--target', t, ...a], { encoding: 'utf8' });
  run('--adopt-hookless-settings');
  run();
  run();
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.env.FOO, '1');
  assert.ok(s.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'the repo window is added beside the owner entry');
  assert.equal(s.effortLevel, 'high');
  assert.equal(run('--check').status, 0, 'no drift after a re-run');
  run('--uninstall');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { env: { FOO: '1' }, effortLevel: 'high' });
});

// BRO-7526: a multi-repo session (cwd /home/user) never read the repo's permissions.allow, so
// Linear (and Claude_Code_Remote) tools prompted on every call even with the connector on
// always-allow and Auto mode. The installer now carries the allow rules into the home settings.
test('repo permissions.allow reaches multi-repo sessions, beside the owner\'s own rules (BRO-7526)', () => {
  const real = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'));
  assert.ok(real.permissions.allow.includes('mcp__Linear'), 'the repo allows the Linear connector');
  const { target } = makeTarget('t-allow');
  const file = path.join(target, '.claude', 'settings.json');
  assert.equal(run(['--target', target]).status, 0);
  const fresh = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(fresh.permissions.allow, real.permissions.allow);
  assert.equal(run(['--target', target, '--check']).status, 0, 'no drift after install');

  // An owner rule (and a deny rule) survive re-runs; an owner rule we did not write is not recorded as ours.
  fresh.permissions.allow.push('Bash(pwd:*)');
  fresh.permissions.deny = ['Bash(rm:*)'];
  fs.writeFileSync(file, JSON.stringify(fresh));
  assert.equal(run(['--target', target]).status, 0);
  const rerun = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(rerun.permissions.allow, [...real.permissions.allow, 'Bash(pwd:*)']);
  assert.deepEqual(rerun.permissions.deny, ['Bash(rm:*)']);
  assert.equal(run(['--target', target, '--check']).status, 0, 'no drift after a re-run');

  // A rule the repo drops later is taken back on the next run; uninstall leaves only the owner's.
  const recorded = rerun._installedAllow;
  assert.deepEqual(recorded, real.permissions.allow);
  assert.equal(run(['--target', target, '--uninstall']).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { permissions: { allow: ['Bash(pwd:*)'], deny: ['Bash(rm:*)'] } });
});

test('an owner rule equal to a repo rule survives uninstall; a malformed allow is left alone (BRO-7526)', () => {
  const real = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'));
  const { target } = makeTarget('t-allow-owner');
  const file = path.join(target, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file));
  const original = { permissions: { allow: ['mcp__Linear', 'Bash(pwd:*)'] } };
  fs.writeFileSync(file, JSON.stringify(original));
  assert.equal(run(['--target', target, '--adopt-hookless-settings']).status, 0);
  run(['--target', target]);
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([...s.permissions.allow].sort(), [...new Set([...real.permissions.allow, 'Bash(pwd:*)'])].sort());
  assert.ok(!s._installedAllow.includes('mcp__Linear'), 'the owner rule is not recorded as ours');
  assert.equal(run(['--target', target, '--check']).status, 0);
  run(['--target', target, '--uninstall']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), original);

  // A rule the repo no longer lists is taken back on the next run; the owner's own stay.
  const { target: t2 } = makeTarget('t-allow-dropped');
  assert.equal(run(['--target', t2]).status, 0);
  const f2 = path.join(t2, '.claude', 'settings.json');
  const g = JSON.parse(fs.readFileSync(f2, 'utf8'));
  g.permissions.allow.push('mcp__StaleRepoRule', 'Bash(pwd:*)');
  g._installedAllow.push('mcp__StaleRepoRule');
  fs.writeFileSync(f2, JSON.stringify(g));
  assert.equal(run(['--target', t2]).status, 0);
  const h = JSON.parse(fs.readFileSync(f2, 'utf8'));
  assert.ok(!h.permissions.allow.includes('mcp__StaleRepoRule'), 'the dropped repo rule is gone');
  assert.ok(h.permissions.allow.includes('Bash(pwd:*)'), 'the owner rule stays');
  assert.ok(!h._installedAllow.includes('mcp__StaleRepoRule'));

  const odd = makeTarget('t-allow-notobject').target;
  const oddFile = path.join(odd, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(oddFile));
  fs.writeFileSync(oddFile, JSON.stringify({ permissions: ['x'] }));
  assert.equal(run(['--target', odd, '--adopt-hookless-settings']).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(oddFile, 'utf8')).permissions, ['x'], 'a non-object permissions is kept as is');

  const bad = makeTarget('t-allow-malformed').target;
  const badFile = path.join(bad, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(badFile));
  fs.writeFileSync(badFile, JSON.stringify({ permissions: { allow: 'mcp__Linear' } }));
  assert.equal(run(['--target', bad, '--adopt-hookless-settings']).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(badFile, 'utf8')).permissions.allow, 'mcp__Linear');
});

test('a repo without allow rules writes no permissions block (BRO-7526)', () => {
  const { settings, allow } = buildSettings({ hooks: {} }, '/home/user');
  assert.deepEqual(allow, []);
  assert.equal(settings.permissions, undefined);
});

// BRO-7180: nothing checked at runtime that the runner actually reaches a hook. The liveness
// probe sends the runner a synthetic event and warns when it never reaches exec. The broken
// runner is a copy pinned to this checkout (R hardcoded) so the warning can only come from
// the forced dedupe, not from the copy living outside the repo; the control copy differs only
// by that pin.
test('liveness probe warns when the runner dedupes every event (BRO-7180)', () => {
  const LIVENESS = path.join(REPO_ROOT, 'scripts', 'lib', 'hook-liveness.js');
  const src = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'hooks', 'lib', 'home-hook-runner.sh'), 'utf8');
  const pinned = src.replace(/^R="\$\(cd .*$/m, `R=${JSON.stringify(REPO_ROOT)}`);
  assert.notEqual(pinned, src, 'R pin applied');
  const mk = (name, body) => {
    const p = path.join(scratch, name, '.claude', 'hooks', 'lib', 'home-hook-runner.sh');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  };
  const broken = pinned.replace(/^P="\$\{CLAUDE_PROJECT_DIR.*$/m, 'exit 0');
  assert.notEqual(broken, pinned, 'dedupe line replaced');
  const probe = (runner) => spawnSync('node', [LIVENESS, '--runner', runner, '--repo', REPO_ROOT], {
    encoding: 'utf8', env: { ...process.env, HOME: fakeHome, CLAUDE_PROJECT_DIR: scratch },
  });
  assert.equal(probe(mk('live-ok', pinned)).stdout.trim(), '', 'control: session outside the repo, healthy runner: no warning');
  assert.match(probe(mk('live-broken', broken)).stdout, /BRO-7180: repo hooks are NOT firing/, 'runner that exits before exec: warns');
  const unset = spawnSync('node', [LIVENESS, '--runner', path.join(REPO_ROOT, '.claude', 'hooks', 'lib', 'home-hook-runner.sh')], { encoding: 'utf8', env: { ...process.env, HOME: fakeHome, CLAUDE_PROJECT_DIR: '' } });
  assert.equal(unset.stdout.trim(), '', 'CLAUDE_PROJECT_DIR unset: the runner falls back to cwd, so does the probe (no false warning)');
  assert.equal(probe(path.join(REPO_ROOT, '.claude', 'hooks', 'lib', 'home-hook-runner.sh')).stdout.trim(), '', 'the real runner is alive');
});

// BRO-7533: owner-approved (2026-11-15, option A) read-only Bash allow rules so Auto mode stops
// prompting in cloud sessions. Guard: the set stays present, and no rule allows a command that writes.
test('repo allows the read-only Bash commands and nothing that writes (BRO-7533)', () => {
  const real = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'));
  const allow = real.permissions.allow;
  // Dropped after review: rg (--pre execs), sort (-o writes), git fetch (--upload-pack execs), git diff/log/show
  // (--output=<file> writes arbitrary content). A prefix rule cannot forbid those flags.
  const wanted = ['cd', 'grep', 'ls', 'cat', 'head', 'tail', 'wc', 'git status'];
  for (const c of ['rg', 'sort', 'git fetch', 'git diff', 'git log', 'git show']) assert.ok(!allow.includes(`Bash(${c}:*)`), `${c} stays out: it can exec or write`);
  for (const c of wanted) assert.ok(allow.includes(`Bash(${c}:*)`), `Bash(${c}:*) is allowed`);
  const bash = allow.filter((r) => r.startsWith('Bash('));
  const writers = /^Bash\((rm|mv|cp|tee|sed|dd|chmod|chown|curl|wget|node|npm|python3?|bash|sh|git (push|commit|add|reset|checkout|merge|rebase|clean|stash|pull))\b/;
  assert.deepEqual(bash.filter((r) => writers.test(r)), [], 'no allowed command name may write');
  assert.deepEqual(bash.filter((r) => !wanted.includes(r.slice(5, -3))), [], 'only the approved read-only set');
});

// BRO-7885 (owner 2026-11-21, option A): peer messaging must not hit a hidden approval. Guard: these exact
// rules stay in the repo allow list and reach the cloud multi-repo install (buildSettings at /home/user). The Mac's own ~/.claude/settings.json is outside this test.
test('peer messaging tools are allowed by exact name and reach the cloud multi-repo home settings (BRO-7885)', () => {
  const real = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'));
  const wanted = ['SendMessage', 'ListAgents', 'mcp__claude-code-remote__send_message', 'mcp__Claude_Code_Remote__send_message'];
  for (const r of wanted) assert.ok(real.permissions.allow.includes(r), `repo allows ${r}`);
  const { allow } = buildSettings(real, '/home/user');
  for (const r of wanted) assert.ok(allow.includes(r), `installer carries ${r} into the home settings`);
});

// BRO-9168: project threads (CLAUDE_CODE_ENTRYPOINT=remote_projects) read user settings only, so the
// guards go into $HOME/.claude/settings.json, gated on that entrypoint, next to what is already there.
const { THREAD_HOOKS, THREAD_OFF, THREAD_MARK, mergeThreadHooks } = require(INSTALLER);

test('every PreToolUse/PostToolUse hook is classified on or off for project threads', () => {
  const repo = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'));
  const names = new Set();
  for (const ev of ['PreToolUse', 'PostToolUse']) for (const g of repo.hooks[ev] || []) for (const h of g.hooks) {
    const m = /\.claude\/hooks\/([\w.-]+\.sh)/.exec(h.command); if (m) names.add(m[1]);
  }
  for (const n of names) assert.equal(THREAD_HOOKS.includes(n) + Object.hasOwn(THREAD_OFF, n), 1, `${n}: put it in THREAD_HOOKS or THREAD_OFF`);
  for (const n of [...THREAD_HOOKS, ...Object.keys(THREAD_OFF)]) assert.ok(names.has(n), `${n} is listed but not wired in .claude/settings.json`);
  assert.ok(!THREAD_HOOKS.includes('block-prompting-remote-tools.sh') && !THREAD_HOOKS.includes('verify-edits.sh'));
});

function threadFixture(name, userSettings) {
  const { target } = makeTarget(name);
  const home = path.join(scratch, `${name}-home`);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const p = path.join(home, '.claude', 'settings.json');
  if (userSettings !== undefined) fs.writeFileSync(p, typeof userSettings === 'string' ? userSettings : JSON.stringify(userSettings, null, 2));
  const go = (args = []) => run(['--target', target, ...args], { HOME: home, BSC_CLOUD_HOME: target });
  return { target, home, p, go };
}

const stall = { type: 'command', command: 'for r in /home/user/Broadwayscore; do exec bash x stop; done; exit 0' };
const ownerPre = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo owner-guard' }] };

test('thread hooks merge into user settings, keep the rest, are idempotent and uninstall cleanly', { skip: process.platform !== 'linux' }, () => {
  const orig = { autoMode: { allow: ['$defaults'] }, hooks: { Stop: [{ hooks: [stall] }], PreToolUse: [ownerPre] } };
  const { p, go } = threadFixture('thread-merge', orig);
  assert.equal(go().status, 0);
  const once = fs.readFileSync(p, 'utf8');
  const s = JSON.parse(once);
  assert.deepEqual(s.autoMode, orig.autoMode);
  assert.deepEqual(s.hooks.Stop, orig.hooks.Stop, 'the stall Stop hook survives; no Stop hook added');
  assert.deepEqual(s.hooks.PreToolUse[0], ownerPre, 'owner entry kept, first');
  const ours = Object.values(s.hooks).flat().flatMap((g) => g.hooks).filter((h) => h.command.endsWith(THREAD_MARK));
  assert.equal(ours.length, THREAD_HOOKS.length);
  for (const n of THREAD_HOOKS) assert.ok(ours.some((h) => h.command.includes(` ${n}; exit 0${THREAD_MARK}`)), n);
  assert.ok(ours.find((h) => h.command.includes('pre-push-land-preflight.sh')).timeout === 280, 'timeouts kept');
  assert.ok(!JSON.stringify(s).includes('block-prompting-remote-tools') && !JSON.stringify(s).includes('verify-edits'));
  assert.equal(go().status, 0);
  assert.equal(fs.readFileSync(p, 'utf8'), once, 're-run writes nothing new');
  assert.equal(go(['--check']).status, 0);
  fs.writeFileSync(p, JSON.stringify(JSON.parse(once)));  // the setup python's own formatting
  assert.equal(go(['--check']).status, 0, 'reformatting alone is not drift');
  assert.equal(go(['--uninstall']).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(p, 'utf8')), orig);
  assert.equal(go(['--check']).status, 1, '--check reports the missing thread hooks');
});

test('a corrupt or odd-shaped user settings file is left byte-identical', { skip: process.platform !== 'linux' }, () => {
  for (const [i, bad] of ['{bad', '[]', '{"hooks":[]}', '{"hooks":{"PreToolUse":{}}}'].entries()) {
    const { p, go } = threadFixture(`thread-bad-${i}`, bad);
    const r = go();
    assert.equal(r.status, 0, 'the /home/user install still succeeds');
    assert.match(r.stderr, /left alone/);
    assert.equal(fs.readFileSync(p, 'utf8'), bad);
    assert.equal(go(['--check']).status, 0, 'an untouchable user file is a warning, not drift (no false BRO-5221 alarm)');
  }
});

test('outside the cloud layout the real user settings are never touched', () => {
  const { home, p } = threadFixture('thread-off');
  const { target } = makeTarget('thread-off-target');
  // BSC_CLOUD_HOME names another dir, as on a Mac or a --target run.
  run(['--target', target], { HOME: home, BSC_CLOUD_HOME: path.join(scratch, 'nowhere') });
  assert.ok(!fs.existsSync(p));
});

test('a generated thread hook runs only in a project thread', { skip: process.platform !== 'linux' }, () => {
  const { target, p, go } = threadFixture('thread-gate', {});
  assert.equal(go().status, 0);
  const s = JSON.parse(fs.readFileSync(p, 'utf8'));
  const h = s.hooks.PreToolUse.flatMap((g) => g.hooks).find((x) => x.command.includes('block-resend-broadcasts.sh'));
  const payload = JSON.stringify({ hook_event_name: 'PreToolUse', cwd: target, tool_name: 'Bash',
    tool_input: { command: 'curl -X POST https://api.resend.com/broadcasts/abc/send' } });
  const runAs = (ep) => spawnSyncStdinFile('bash', ['-c', h.command], { cwd: target, input: payload, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, HOME: fakeHome, CLAUDE_PROJECT_DIR: '', CLAUDE_CODE_ENTRYPOINT: ep } });
  assert.equal(runAs('remote_projects').status, 2, 'blocks a direct Resend broadcast send in a thread');
  assert.equal(runAs('remote').status, 0, 'ordinary sessions: no-op (project settings already run it)');
  // Working inside the checkout, whose .claude/settings.json wires the hook: the runner must not
  // assume project settings ran it, because a thread loads none (BRO-9168 review finding).
  const inRepo = spawnSyncStdinFile('bash', ['-c', h.command], { cwd: REPO_ROOT, input: payload.replace(JSON.stringify(target), JSON.stringify(REPO_ROOT)), encoding: 'utf8', timeout: 30000,
    env: { ...process.env, HOME: fakeHome, CLAUDE_PROJECT_DIR: REPO_ROOT, CLAUDE_CODE_ENTRYPOINT: 'remote_projects' } });
  assert.equal(inRepo.status, 2, 'still blocks with the session dir inside the checkout');
});

test('mergeThreadHooks drops a stale thread hook from a mixed group and keeps its neighbour', () => {
  const stale = { type: 'command', command: `old${THREAD_MARK}` };
  const r = mergeThreadHooks(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [stale, { type: 'command', command: 'keep' }] }] } }), {});
  assert.deepEqual(r.settings.hooks.PreToolUse, [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'keep' }] }]);
});

// BRO-9352: the 127KB .github/workflows/CLAUDE.md auto-loaded on every workflow read and refilled
// a worker's context after each compaction. claudeMdExcludes must reach multi-repo sessions too,
// beside the owner's own patterns, and uninstall must take back only ours.
test('claudeMdExcludes reaches multi-repo sessions beside the owner\'s own (BRO-9352)', () => {
  const real = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'));
  assert.ok(Array.isArray(real.claudeMdExcludes) && real.claudeMdExcludes.length, 'the repo lists oversized CLAUDE.md files');
  const { target } = makeTarget('excludes-multi');
  fs.mkdirSync(path.join(target, '.claude'));
  const file = path.join(target, '.claude', 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ claudeMdExcludes: ['/owner/own/CLAUDE.md'] }));
  const go = (...a) => run(['--target', target, ...a]);
  assert.equal(go('--adopt-hookless-settings').status, 0);
  assert.equal(go().status, 0);
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const pat of real.claudeMdExcludes) assert.ok(s.claudeMdExcludes.includes(pat), `repo pattern ${pat} installed`);
  assert.ok(s.claudeMdExcludes.includes('/owner/own/CLAUDE.md'), 'owner pattern kept');
  assert.equal(go('--check').status, 0, 'no drift after a re-run');
  assert.equal(go('--uninstall').status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { claudeMdExcludes: ['/owner/own/CLAUDE.md'] });
});

// Project threads read only $HOME/.claude/settings.json (BRO-9168), so the excludes go there too.
test('claudeMdExcludes reaches project-thread user settings and uninstalls cleanly (BRO-9352)', { skip: process.platform !== 'linux' }, () => {
  const real = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'));
  const orig = { autoMode: { allow: ['$defaults'] }, claudeMdExcludes: ['/owner/thread/CLAUDE.md'] };
  const { p, go } = threadFixture('thread-excludes', orig);
  assert.equal(go().status, 0);
  const s = JSON.parse(fs.readFileSync(p, 'utf8'));
  for (const pat of real.claudeMdExcludes) assert.ok(s.claudeMdExcludes.includes(pat), `repo pattern ${pat} in thread settings`);
  assert.ok(s.claudeMdExcludes.includes('/owner/thread/CLAUDE.md'), 'owner pattern kept');
  assert.equal(go(['--check']).status, 0);
  assert.equal(go(['--uninstall']).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(p, 'utf8')), orig);
});

test('mergeThreadHooks leaves a malformed claudeMdExcludes alone', () => {
  const r = mergeThreadHooks(JSON.stringify({ claudeMdExcludes: 'x' }), {}, false, ['**/a/CLAUDE.md']);
  assert.deepEqual(r.settings, { claudeMdExcludes: 'x' });
});
