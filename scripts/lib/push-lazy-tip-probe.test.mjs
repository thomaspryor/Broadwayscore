// BRO-4688: in a blob:none clone (the CI checkouts that push) a bare
// `git cat-file -e <unknown tip>^{commit}` lazy-fetches the tip without
// negotiation: the whole history again. That made each push attempt ~52s, so
// main kept moving first and the job threw its commit away.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(LIB, '../..');
const env = {
  ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.t',
};
delete env.GIT_NO_LAZY_FETCH;
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Bare origin with HISTORY commits, a blob:none runner clone holding one local
// commit, then one more commit on origin the runner has never seen.
const HISTORY = 40;
function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro4688-'));
  const at = (n) => path.join(tmp, n);
  const commit = (repo, file) => {
    fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'data', file), '{}\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', file);
  };
  git(tmp, 'init', '-q', '-b', 'main', 'seed');
  for (let i = 0; i < HISTORY; i++) commit(at('seed'), `h${i}.json`);
  git(tmp, 'clone', '-q', '--bare', 'seed', 'origin.git');
  git(at('origin.git'), 'config', 'uploadpack.allowFilter', 'true');
  git(at('origin.git'), 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(tmp, 'clone', '-q', '--filter=blob:none', `file://${at('origin.git')}`, 'runner');
  const base = git(at('runner'), 'rev-parse', 'HEAD');
  commit(at('runner'), 'ours.json');
  commit(at('seed'), 'theirs.json');
  git(at('origin.git'), 'fetch', '-q', at('seed'), 'main:main');
  return { tmp, origin: at('origin.git'), runner: at('runner'), base };
}

// Commit objects stored across all packs: a re-downloaded history counts again.
function packedCommits(repo) {
  const dir = path.join(repo, '.git/objects/pack');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.idx'))
    .reduce((n, f) => n + (git(repo, 'verify-pack', '-v', path.join(dir, f)).match(/^\w+ commit /gm) || []).length, 0);
}

test('the API fallback lands on a moved main without re-downloading history', () => {
  const f = fixture();
  try {
    assert.equal(packedCommits(f.runner), HISTORY);
    const r = spawnSync('bash', [path.join(LIB, 'push-via-git-api.sh'), 'main', f.base, '2'], { cwd: f.runner, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const files = git(f.origin, 'ls-tree', '-r', '--name-only', 'main');
    assert.match(files, /data\/ours\.json/);
    assert.match(files, /data\/theirs\.json/);
    const extra = packedCommits(f.runner) - HISTORY;
    assert.ok(extra <= 2, `fetched ${extra} commits for a 1-commit gap`);
  } finally { fs.rmSync(f.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('push-with-retry.sh first-attempt tip check transfers nothing for an unknown tip', () => {
  const src = fs.readFileSync(path.join(LIB, 'push-with-retry.sh'), 'utf8');
  const fn = src.match(/^refine_entry_base_from_remote_tip\(\) \{[\s\S]*?^\}/m)[0];
  const f = fixture();
  try {
    const r = spawnSync('bash', ['-c', `
      _set_net_op_timeout() { _LAST_NET_TIMEOUT=30; }
      _timeout() { shift; "$@"; }
      refine_entry_base() { echo "REFINED $1"; }
      GIT_LOW_SPEED_TIME=45; PULL_BRANCH=main
      ${fn}
      refine_entry_base_from_remote_tip`], { cwd: f.runner, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '', 'an unknown tip is a no-op');
    assert.equal(packedCommits(f.runner), HISTORY);
  } finally { fs.rmSync(f.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('no commit probe in the push and land paths may lazy-fetch', () => {
  const files = ['scripts/lib/push-via-git-api.sh', 'scripts/lib/push-with-retry.sh', 'scripts/hooks/pre-push', '.github/workflows/land.yml'];
  let seen = 0;
  for (const file of files) {
    fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*#/.test(line) || !/git cat-file -e "\$\{?\w+\}?\^\{commit\}"/.test(line)) return;
      seen++;
      assert.match(line, /GIT_NO_LAZY_FETCH=1 git cat-file/, `${file}:${i + 1} probes a commit without GIT_NO_LAZY_FETCH=1`);
    });
  }
  assert.ok(seen >= 6, `expected the known probe sites, saw ${seen}`);
});
