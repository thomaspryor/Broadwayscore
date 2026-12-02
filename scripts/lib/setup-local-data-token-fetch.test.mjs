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

function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-'));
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
  // The stored origin URL is tokenless and unreachable without the proxy's credential.
  git(clone, 'remote', 'set-url', 'origin', path.join(tmp, 'no-credential.git'));
  fs.writeFileSync(path.join(seed, 'shows.json'), '[1]');
  git(seed, 'commit', '-qam', 'two'); git(seed, 'push', '-q', origin, 'HEAD:main');
  return { home, clone, origin, tip: git(seed, 'rev-parse', 'HEAD') };
}
function projectCopy(home) {
  const proj = path.join(home, 'proj');
  fs.mkdirSync(path.join(proj, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'data'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'scripts/lib'), path.join(proj, 'scripts/lib'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/setup-local-data.sh'), path.join(proj, 'scripts/setup-local-data.sh'));
  return proj;
}
const run = (f) => spawnSync('bash', [path.join(projectCopy(f.home), 'scripts/setup-local-data.sh')], {
  cwd: f.home,
  encoding: 'utf8',
  timeout: 120000,
  env: {
    ...process.env, HOME: f.home, REVIEW_TEXTS_TOKEN: TOKEN, GH_TOKEN: '', CLAUDE_CODE_REMOTE: '',
    // Route the token URL to the local bare repo, so only a fetch that uses the token URL succeeds.
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${f.origin}.insteadOf`, GIT_CONFIG_VALUE_0: TOKEN_URL,
  },
});

test('token auth: an existing clone with a tokenless origin is updated through the token URL', () => {
  const f = fixture();
  const out = run(f);
  assert.equal(git(f.clone, 'rev-parse', 'HEAD'), f.tip, `clone updated\n${out.stdout.slice(-800)}\n${out.stderr.slice(-400)}`);
  assert.doesNotMatch(out.stdout, /Failed to update existing/);
  // The stored origin URL never gains the token.
  assert.doesNotMatch(git(f.clone, 'remote', 'get-url', 'origin'), new RegExp(TOKEN));
});

test('a failed update never prints the token', () => {
  const f = fixture();
  fs.rmSync(f.origin, { recursive: true, force: true });
  const out = run(f);
  assert.match(out.stdout, /Failed to update existing/);
  assert.doesNotMatch(out.stdout + out.stderr, new RegExp(TOKEN));
});
