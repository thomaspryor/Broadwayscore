// BRO-10034: an open project thread must pick up gates landed after it started. home-hook-runner.sh starts the existing
// background sync (code-checkout-staleness.js --bg-sync); this checks the wiring, that file's own tests check the sync.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spawnSyncStdinFile } from '../../tests/helpers/spawn-stdin-file.mjs';
import { createRequire } from 'node:module';

const { makeTmpDir } = createRequire(import.meta.url)('./tmpdir-for-tests.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const g = (d, ...a) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { encoding: 'utf8' });
const get = (d, f) => fs.readFileSync(path.join(d, f), 'utf8');
const GATE = '.claude/hooks/worktree-enforce.sh';

// A thread checkout (detached, as the platform makes it) with this repo's real runner, one commit behind origin.
function thread() {
  const base = makeTmpDir(after, 'thread-refresh-');
  const origin = path.join(base, 'origin'); const d = path.join(base, 'thread');
  for (const f of ['.claude/hooks/lib/home-hook-runner.sh', 'scripts/lib/stall-stop-runner.sh', 'scripts/lib/code-checkout-staleness.js']) {
    fs.mkdirSync(path.dirname(path.join(origin, f)), { recursive: true }); fs.copyFileSync(path.join(ROOT, f), path.join(origin, f));
  }
  fs.mkdirSync(path.join(origin, 'data')); fs.writeFileSync(path.join(origin, 'data/log.jsonl'), 'a\n'); // test-data-write-guard-allow: a throwaway repo under makeTmpDir
  fs.writeFileSync(path.join(origin, GATE), '#!/usr/bin/env bash\n# old gate\nexit 0\n');
  g(origin, 'init', '-q', '-b', 'main'); g(origin, 'add', '-A'); g(origin, 'commit', '-qm', 'one');
  execFileSync('git', ['clone', '-q', origin, d]); g(d, 'checkout', '-q', '--detach');
  fs.writeFileSync(path.join(origin, GATE), '#!/usr/bin/env bash\n# new gate\nexit 0\n'); fs.writeFileSync(path.join(origin, 'data/log.jsonl'), 'a\nb\n'); // test-data-write-guard-allow: a throwaway repo under makeTmpDir
  g(origin, 'commit', '-qam', 'two');
  return { d, base };
}
const post = ({ d, base }, entry) => spawnSyncStdinFile('bash', [path.join(d, '.claude/hooks/lib/home-hook-runner.sh'), 'worktree-enforce.sh'], {
  input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__post_message', cwd: base, tool_input: { text: 'hi' } }), encoding: 'utf8',
  env: { ...process.env, HOME: base, CLAUDE_CODE_ENTRYPOINT: entry, CODE_SYNC_DISABLED: '', CODE_CHECKOUT_BG_LOG: path.join(base, 'bg.log'), CODE_CHECKOUT_BG_LOCK: path.join(base, 'bg.lock') },
});
const settled = async ({ d }, ms) => { for (let t = 0; t < ms && !get(d, GATE).includes('new gate'); t += 50) await new Promise((r) => setTimeout(r, 50)); return get(d, GATE).includes('new gate'); };

test('a post from an open thread brings its checkout up to the landed gate, keeping a dirty data log', async () => {
  const t = thread(); fs.appendFileSync(path.join(t.d, 'data/log.jsonl'), 'mine\n'); // test-data-write-guard-allow: a throwaway repo under makeTmpDir
  assert.equal(post(t, 'remote_projects').status, 0);
  assert.equal(await settled(t, 20000), true);
  for (let i = 0; i < 100 && fs.existsSync(path.join(t.base, 'bg.lock')); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(get(t.d, 'data/log.jsonl'), /mine/);
});

test('it runs in project threads only, and at most every 30 minutes', async () => {
  const plain = thread(); post(plain, 'cli'); assert.equal(fs.existsSync(path.join(plain.d, '.git/bsc-refresh')), false);
  const recent = thread(); fs.writeFileSync(path.join(recent.d, '.git/bsc-refresh'), ''); post(recent, 'remote_projects');
  assert.equal(await settled(recent, 1500), false);
  assert.equal(fs.existsSync(path.join(recent.base, 'bg.log')), false);
});

test('a sync that cannot run (origin gone) leaves the thread and its gate working', async () => {
  const t = thread(); fs.rmSync(path.join(t.base, 'origin'), { recursive: true });
  assert.equal(post(t, 'remote_projects').status, 0);
  assert.equal(await settled(t, 1500), false);
  assert.match(get(t.d, GATE), /old gate/);
  spawnSync('pkill', ['-f', t.base]); // it would otherwise retry the fetch for two minutes
});
