// BRO-10371: a long-lived project thread refreshes its code in the background, but kept the hook matchers from install
// day. The background sync must leave no drifted thread hook behind. End to end: real clone, real installer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OLD_MATCHER = 'mcp__old__only';
const { THREAD_MARK } = createRequire(import.meta.url)('../install-home-claude-config.js');
const FILES = ['.claude/settings.json', 'scripts/install-home-claude-config.js', 'scripts/lib/cli-help.js', 'scripts/lib/code-checkout-staleness.js'];
const skip = process.platform !== 'linux' && 'thread hooks are only wired in the Linux cloud layout';

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'thread-hooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const origin = path.join(dir, 'origin');
  const cloud = path.join(dir, 'user');
  const home = path.join(dir, 'home');
  const repo = path.join(cloud, 'Broadwayscore');
  for (const f of FILES) cpSync(path.join(ROOT, f), path.join(origin, f));
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'init');
  mkdirSync(cloud, { recursive: true });
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'pipe' });
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  const settings = path.join(home, '.claude', 'settings.json');
  writeFileSync(settings, JSON.stringify({ model: 'kept', hooks: { PreToolUse: [{ matcher: OLD_MATCHER, hooks: [{ type: 'command', command: `true${THREAD_MARK}` }] }] } }));
  const sync = (entrypoint) => execFileSync(process.execPath, [path.join(repo, 'scripts/lib/code-checkout-staleness.js'), '--bg-sync', repo], {
    stdio: 'pipe',
    env: {
      PATH: process.env.PATH, HOME: home, BSC_CLOUD_HOME: cloud, CLAUDE_CODE_ENTRYPOINT: entrypoint,
      CODE_CHECKOUT_BG_LOG: path.join(dir, 'bg.log'), CODE_CHECKOUT_BG_LOCK: path.join(dir, 'lock'),
    },
  });
  return { repo, sync, read: () => readFileSync(settings, 'utf8') };
}

test('a project thread gets the current hook matchers after a background sync', { skip }, (t) => {
  const { sync, read } = setup(t);
  sync('remote_projects');
  const text = read();
  assert.ok(!text.includes(OLD_MATCHER), 'the drifted matcher is still installed');
  assert.ok(text.includes('worktree-enforce.sh'));
  assert.equal(JSON.parse(text).model, 'kept');
});

test('another kind of session is left alone', { skip }, (t) => {
  const { sync, read } = setup(t);
  sync('remote_mobile');
  assert.ok(read().includes(OLD_MATCHER));
});

test('a locally edited installer is never run into the hook list', { skip }, (t) => {
  const { repo, sync, read } = setup(t);
  writeFileSync(path.join(repo, '.claude/settings.json'), '{}');
  sync('remote_projects');
  assert.ok(read().includes(OLD_MATCHER));
});

test('a second sync adds nothing twice', { skip }, (t) => {
  const { sync, read } = setup(t);
  sync('remote_projects');
  const first = read();
  sync('remote_projects');
  assert.equal(read(), first);
});
