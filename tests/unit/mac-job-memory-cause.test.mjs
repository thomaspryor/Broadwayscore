// BRO-10071: three finished Mac jobs were killed at 15-20 GB while running `git push`. When main moved after the
// clone's last fetch, the remote advertised no commit the clone had, so git re-packed history the remote already held.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const setup = fs.readFileSync(new URL('../../scripts/setup-local-data.sh', import.meta.url), 'utf8');

/** Objects a push sends from a clone whose origin/main is behind, under the global git config setup-local-data.sh writes. */
function objectsPushed(t, configLines) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'push-negotiate-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  // Inside a git hook GIT_DIR points at the real repo: none of it may leak in.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const env = { ...clean, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  // No detached background gc: it would still be writing while the folder is removed.
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n[receive]\n\tautogc = false\n');
  for (const line of configLines) execFileSync('bash', ['-c', line], { env, cwd: root });
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commit = (cwd, text) => { fs.writeFileSync(path.join(cwd, 'data.json'), text); git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', text); };
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', '-q', 'origin.git', 'bot');
  const bot = path.join(root, 'bot');
  git(bot, 'checkout', '-q', '-B', 'main');
  for (let i = 0; i < 20; i++) commit(bot, `history ${i}`);
  git(bot, 'push', '-q', 'origin', 'main');
  git(root, 'clone', '-q', 'origin.git', 'job');
  commit(bot, 'main moved on'); git(bot, 'push', '-q', 'origin', 'main'); // the job never fetches this
  const job = path.join(root, 'job');
  git(job, 'checkout', '-q', '-b', 'fix'); commit(job, 'the fix');
  const r = spawnSync('git', ['push', '--progress', 'origin', 'HEAD:refs/heads/land/fix'], { cwd: job, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return Number(/Total (\d+)/.exec(r.stderr)[1]);
}

test('a push from a clone behind main sends its own commit, not history the remote has', (t) => {
  const lines = setup.split('\n').filter((l) => /^git config --global push\./.test(l)).map((l) => l.replace(/\\$/, ''));
  assert.ok(lines.length > 0, 'setup-local-data.sh sets no push.* option');
  assert.ok(objectsPushed(t, []) >= 60, 'the failure this guards against still reproduces without the setting');
  assert.equal(objectsPushed(t, lines), 3);
});
