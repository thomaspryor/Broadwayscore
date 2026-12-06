// BRO-8694: with token auth, updating an existing core-data clone must fetch with the token.
// The clone's origin URL is tokenless; a plain `git fetch origin` had no credential in a cloud
// session without the data repo attached, so setup exited 1 and review texts never cloned.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' }).trim();
const TOKEN = 'testtoken123';
const TOKEN_URL = `https://x-access-token:${TOKEN}@github.com/thomaspryor/broadway-scorecard-data.git`;
const PLAIN_URL = 'https://github.com/thomaspryor/broadway-scorecard-data.git';
const GUARD = path.join(ROOT, 'scripts/lib/core-data-clone-guard.sh');

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const origin = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'shows.json'), '[]');
  git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'one');
  git(tmp, 'clone', '-q', '--bare', seed, origin);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const clone = path.join(home, 'broadway-scorecard-data');
  git(tmp, 'clone', '-q', origin, clone);
  // The stored origin URL is the tokenless GitHub URL; the env below makes it unreachable (no credential).
  git(clone, 'remote', 'set-url', 'origin', PLAIN_URL);
  fs.writeFileSync(path.join(seed, 'shows.json'), '[1]');
  git(seed, 'commit', '-qam', 'two'); git(seed, 'push', '-q', origin, 'HEAD:main');
  return { tmp, home, clone, origin, tip: git(seed, 'rev-parse', 'HEAD') };
}
function projectCopy(home) {
  const proj = path.join(home, 'proj');
  fs.mkdirSync(path.join(proj, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'data'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'scripts/lib'), path.join(proj, 'scripts/lib'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/setup-local-data.sh'), path.join(proj, 'scripts/setup-local-data.sh'));
  return proj;
}
// routes: where the token URL and the plain origin URL really go (a path, or a dead path = no credential).
const run = (f, args = [], routes = {}) => {
  const dead = path.join(f.tmp, 'no-credential.git');
  const tokenTo = routes.token ?? f.origin;
  const plainTo = routes.plain ?? dead;
  return spawnSync('bash', [path.join(projectCopy(f.home), 'scripts/setup-local-data.sh'), ...args], {
    cwd: f.home,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env, HOME: f.home, REVIEW_TEXTS_TOKEN: routes.noToken ? '' : TOKEN, GH_TOKEN: '', CLAUDE_CODE_REMOTE: '',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.${tokenTo}.insteadOf`, GIT_CONFIG_VALUE_0: TOKEN_URL,
      GIT_CONFIG_KEY_1: `url.${plainTo}.insteadOf`, GIT_CONFIG_VALUE_1: PLAIN_URL,
    },
  });
};

test('token auth: an existing clone with a tokenless origin is updated through the token URL', (t) => {
  const f = fixture(t);
  const out = run(f);
  assert.equal(git(f.clone, 'rev-parse', 'HEAD'), f.tip, `clone updated\n${out.stdout.slice(-800)}\n${out.stderr.slice(-400)}`);
  assert.doesNotMatch(out.stdout, /Failed to update existing/);
  // The stored origin URL never gains the token.
  assert.doesNotMatch(git(f.clone, 'remote', 'get-url', 'origin'), new RegExp(TOKEN));
});

test('a failed update never prints the token', (t) => {
  const f = fixture(t);
  fs.rmSync(f.origin, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  const out = run(f, [], { token: path.join(f.tmp, 'gone.git') });
  assert.match(out.stdout, /Failed to update existing/);
  assert.doesNotMatch(out.stdout + out.stderr, new RegExp(TOKEN));
});

test('token set, --link-only: a clean clone with a tokenless origin is fast-forwarded, no STALE', (t) => {
  const f = fixture(t);
  const out = run(f, ['--link-only']);
  assert.equal(git(f.clone, 'rev-parse', 'HEAD'), f.tip, `clone fast-forwarded\n${out.stdout.slice(-800)}`);
  assert.doesNotMatch(out.stdout, /could not reach origin|STALE:/);
});

test('a stale token falls back to the working origin credential (owner Mac case)', (t) => {
  const f = fixture(t);
  const out = run(f, [], { token: path.join(f.tmp, 'bad-token.git'), plain: f.origin });
  assert.equal(git(f.clone, 'rev-parse', 'HEAD'), f.tip, out.stdout.slice(-800));
  assert.doesNotMatch(out.stdout, /Failed to update existing/);
});

test('core_data_fetch_srcs: token URL only when origin is the GitHub data repo', (t) => {
  const f = fixture(t);
  const srcs = (env) => execFileSync('bash', ['-c', `source "${GUARD}"; core_data_fetch_srcs "$1"`, '_', f.clone],
    { encoding: 'utf8', env: { ...process.env, REVIEW_TEXTS_TOKEN: '', GH_TOKEN: '', ...env } }).trim().split('\n');
  assert.deepEqual(srcs({ GH_TOKEN: TOKEN }), [TOKEN_URL, 'origin']);
  assert.deepEqual(srcs({}), ['origin']);
  git(f.clone, 'remote', 'set-url', 'origin', 'git@github.com:thomaspryor/broadway-scorecard-data.git');
  assert.deepEqual(srcs({ GH_TOKEN: TOKEN }), [TOKEN_URL, 'origin']);
  // A mirror, fork or local origin is never swapped for the GitHub repo.
  for (const u of [f.origin, 'https://github.com/someone-else/broadway-scorecard-data.git', 'https://github.com/thomaspryor/broadway-scorecard-data-mirror.git']) {
    git(f.clone, 'remote', 'set-url', 'origin', u);
    assert.deepEqual(srcs({ GH_TOKEN: TOKEN }), ['origin'], u);
  }
});
