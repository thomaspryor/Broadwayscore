import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { apiFallbackMergerFor } = require('../../scripts/lib/reconcile-merged-json');

const push = fileURLToPath(new URL('../../scripts/lib/push-with-retry.sh', import.meta.url));
const file = 'data/show-score-urls.json';
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|PUSH_|GITHUB_|CI$)/.test(k))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).trim();
const write = (dir, shows) => { fs.mkdirSync(path.join(dir, 'data'), { recursive: true }); fs.writeFileSync(path.join(dir, file), JSON.stringify({ shows }, null, 2) + '\n'); }; // test-data-write-guard-allow: dir is a disposable clone under mkdtempSync

test('concurrent Show Score additions survive a real push and preserve a deletion', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'show-score-push-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const origin = path.join(tmp, 'origin.git'), writer = path.join(tmp, 'writer'), runner = path.join(tmp, 'runner');
  git(tmp, 'init', '-q', '--bare', origin);
  for (const [key, value] of [['gc.auto', '0'], ['gc.autoDetach', 'false'], ['maintenance.auto', 'false'], ['receive.autogc', 'false']]) git(origin, 'config', key, value);
  git(tmp, 'init', '-q', '-b', 'main', writer);
  write(writer, { old: 'old-url', seed: 'seed-url' });
  git(writer, 'add', file); git(writer, 'commit', '-qm', 'base'); git(writer, 'remote', 'add', 'origin', origin); git(writer, 'push', '-q', 'origin', 'main');
  git(tmp, 'clone', '-q', '-b', 'main', origin, runner);
  write(runner, { seed: 'seed-url', local: 'local-url' }); git(runner, 'commit', '-qam', 'local');
  write(writer, { old: 'old-url', seed: 'seed-url', remote: 'remote-url' }); git(writer, 'commit', '-qam', 'remote'); git(writer, 'push', '-q', 'origin', 'main');
  const result = spawnSync('bash', [push, '3', 'main'], { cwd: runner, encoding: 'utf8', timeout: 120000, env: { ...env, PUSH_RECONCILE_MERGED_JSON: '0', PUSH_SKIP_LEDGER: '1', PUSH_SKIP_FAILURE_LEDGER: '1', PUSH_API_FALLBACK_DISABLE: '1', PUSH_DEADLINE_SEC: '90', PUSH_FAILURE_LOG: path.join(tmp, 'failures.jsonl') } });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(git(origin, 'show', `main:${file}`)).shows, { seed: 'seed-url', local: 'local-url', remote: 'remote-url' });
});

test('API fallback merges concurrent additions and respects a local deletion', () => {
  const base = { shows: { old: 'old-url', seed: 'seed-url' } };
  const local = { shows: { seed: 'seed-url', local: 'local-url' } };
  const remote = { shows: { ...base.shows, remote: 'remote-url' } };
  assert.deepEqual(apiFallbackMergerFor(file).merge(local, remote, base).merged.shows,
    { seed: 'seed-url', local: 'local-url', remote: 'remote-url' });
});
