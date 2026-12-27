// BRO-10034: an open project thread must pick up hooks landed after it started, without losing local edits.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { makeTmpDir } = createRequire(import.meta.url)('./tmpdir-for-tests.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'scripts/lib/refresh-thread-checkout.sh');
const g = (d, ...a) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { encoding: 'utf8' }).trim();
const put = (d, f, s) => fs.writeFileSync(path.join(d, f), s);
const get = (d, f) => fs.readFileSync(path.join(d, f), 'utf8');

// origin with one commit, a clone of it (the thread), then a second commit landed on origin.
function setup() {
  const base = makeTmpDir(after, 'thread-refresh-');
  const origin = path.join(base, 'origin'); const thread = path.join(base, 'thread');
  fs.mkdirSync(origin); g(origin, 'init', '-q', '-b', 'main');
  put(origin, '.gitattributes', 'log.jsonl merge=union\n'); put(origin, 'log.jsonl', 'a\n'); put(origin, 'gate.sh', 'old\n'); put(origin, 'other.txt', 'x\n');
  g(origin, 'add', '-A'); g(origin, 'commit', '-qm', 'one');
  execFileSync('git', ['clone', '-q', origin, thread]);
  put(origin, 'gate.sh', 'new\n'); put(origin, 'log.jsonl', 'a\nb\n'); g(origin, 'commit', '-qam', 'two');
  return thread;
}
const run = (d, env = {}) => spawnSync('bash', [SCRIPT, d], { encoding: 'utf8', env: { ...process.env, ...env } });

test('a clean checkout moves to the landed gate', () => {
  const d = setup(); run(d);
  assert.equal(get(d, 'gate.sh'), 'new\n');
  assert.match(get(d, '.git/bsc-refresh'), /current/);
  assert.equal(fs.existsSync(path.join(d, '.git/bsc-refresh.lock')), false);
});

test('a detached HEAD or an empty work branch (how threads really start) is updated too', () => {
  for (const how of [['checkout', '-q', '--detach'], ['checkout', '-qb', 'work']]) {
    const d = setup(); g(d, ...how); run(d); assert.equal(get(d, 'gate.sh'), 'new\n', how.join(' '));
  }
});

test('local lines in an append-only log are kept and do not block the update', () => {
  const d = setup(); fs.appendFileSync(path.join(d, 'log.jsonl'), 'mine\n+plus\n'); run(d);
  assert.equal(get(d, 'gate.sh'), 'new\n');
  assert.equal(get(d, 'log.jsonl'), 'a\nb\nmine\n+plus\n');
});

test('a local edit, a local commit, a rebase in progress and the off switch are left alone', () => {
  let d = setup(); put(d, 'gate.sh', 'mine\n'); fs.appendFileSync(path.join(d, 'log.jsonl'), 'l\n'); run(d);
  assert.equal(get(d, 'gate.sh'), 'mine\n'); assert.equal(get(d, 'log.jsonl'), 'a\nl\n'); assert.match(get(d, '.git/bsc-refresh'), /local edit in gate\.sh/);
  d = setup(); put(d, 'other.txt', 'y\n'); g(d, 'commit', '-qam', 'local'); run(d);
  assert.equal(get(d, 'gate.sh'), 'old\n'); assert.equal(get(d, 'other.txt'), 'y\n');
  d = setup(); fs.mkdirSync(path.join(d, '.git/rebase-merge')); run(d); assert.equal(get(d, 'gate.sh'), 'old\n');
  d = setup(); put(d, 'log.jsonl', 'rewritten\n'); run(d); assert.equal(get(d, 'log.jsonl'), 'rewritten\n');
  d = setup(); run(d, { THREAD_CHECKOUT_REFRESH_DISABLED: '1' }); assert.equal(get(d, 'gate.sh'), 'old\n');
});

test('home-hook-runner.sh starts it in project threads only, and at most every 30 minutes', async () => {
  const lines = get(ROOT, '.claude/hooks/lib/home-hook-runner.sh').split('\n').filter((l) => l.includes('refresh-thread-checkout.sh'));
  assert.equal(lines.length, 1);
  const go = (d, entry) => spawnSync('bash', ['-c', `OURS=${d}/.git; R=${d}; ${lines[0]}`], { env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: entry } });
  const wait = async (d, ms) => { for (let t = 0; t < ms && get(d, 'gate.sh') !== 'new\n'; t += 50) await new Promise((r) => setTimeout(r, 50)); return get(d, 'gate.sh'); };
  const ready = () => { const d = setup(); fs.mkdirSync(path.join(d, 'scripts/lib'), { recursive: true }); fs.copyFileSync(SCRIPT, path.join(d, 'scripts/lib/refresh-thread-checkout.sh')); return d; };
  let d = ready(); go(d, 'cli'); assert.equal(await wait(d, 400), 'old\n');
  put(d, '.git/bsc-refresh', 'just now'); go(d, 'remote_projects'); assert.equal(await wait(d, 400), 'old\n');
  d = ready(); go(d, 'remote_projects'); assert.equal(await wait(d, 10000), 'new\n');
});
