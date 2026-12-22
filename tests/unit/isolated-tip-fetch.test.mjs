// BRO-8968: reading origin/main's tip must never make the caller's checkout shallow.
// validate-data.js -> image-pointers.fileOnOriginMain ran `git fetch --depth=1 origin main` in the
// complete CI checkout; .git/shallow grafted the tip, HEAD lost its merge-base with origin/main, and
// push-with-retry.sh refused collect-review-texts' final push. These tests drive the real callers
// against a file:// origin and assert the checkout stays complete with a merge-base.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8968-'));
  const origin = path.join(base, 'origin');
  const work = path.join(base, 'work');
  execFileSync('git', ['init', '-q', '-b', 'main', origin]);
  const commit = (dir, file, body, msg) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), body);
    git(dir, 'add', '-A');
    git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg);
  };
  commit(origin, 'a.txt', '1', 'c1');
  commit(origin, 'a.txt', '2', 'c2');
  execFileSync('git', ['clone', '-q', `file://${origin}`, work]);
  // main moves on after the checkout (the BRO-8228 race): a new image + a landings ledger.
  commit(origin, 'public/images/shows/new-show/poster.webp', 'img', 'c3 image');
  commit(origin, 'data/audit/landings.jsonl', '{"sha":"abc"}\n', 'c4 ledger');
  commit(work, 'local.txt', 'x', 'local job commit');
  return { base, origin, work };
}

function assertComplete(work) {
  assert.equal(git(work, 'rev-parse', '--is-shallow-repository'), 'false', 'checkout turned shallow');
  git(work, 'fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main');
  assert.match(git(work, 'merge-base', 'HEAD', 'origin/main'), /^[0-9a-f]{40}$/, 'HEAD lost its merge-base with origin/main');
}

test('image-pointers.fileOnOriginMain reads main without making the checkout shallow', () => {
  const { base, work } = fixture();
  try {
    const modPath = path.join(ROOT, 'scripts/lib/image-pointers.js');
    delete require.cache[require.resolve(modPath)];
    const { fileOnOriginMain } = require(modPath);
    assert.equal(fileOnOriginMain('/images/shows/new-show/poster.webp', { cwd: work }), true, 'new image on main not seen');
    assert.equal(fileOnOriginMain('/images/shows/nope/poster.webp', { cwd: work }), false);
    assertComplete(work);
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }); }
});

test('check-direct-push-to-main.fetchOriginLandings reads main without making the checkout shallow', () => {
  const { base, work } = fixture();
  try {
    const { fetchOriginLandings } = require(path.join(ROOT, 'scripts/check-direct-push-to-main.js'));
    const r = fetchOriginLandings(work);
    assert.equal(r.available, true);
    assert.equal(r.rows.length, 1);
    assertComplete(work);
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }); }
});

test('withIsolatedTip: unreachable origin throws, checkout untouched', () => {
  const { base, origin, work } = fixture();
  try {
    fs.rmSync(origin, { recursive: true, force: true, maxRetries: 3 });
    const { withIsolatedTip } = require(path.join(ROOT, 'scripts/lib/isolated-tip-fetch.js'));
    assert.throws(() => withIsolatedTip(work, () => 'x', { timeoutMs: 20_000 }));
    assert.equal(git(work, 'rev-parse', '--is-shallow-repository'), 'false');
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }); }
});

test('an inherited GIT_DIR cannot point the isolated fetch back at the checkout', () => {
  const { base, work } = fixture();
  const saved = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = path.join(work, '.git');
    const modPath = path.join(ROOT, 'scripts/lib/image-pointers.js');
    delete require.cache[require.resolve(modPath)];
    const { fileOnOriginMain } = require(modPath);
    assert.equal(fileOnOriginMain('/images/shows/new-show/poster.webp', { cwd: work }), true);
    delete process.env.GIT_DIR;
    assertComplete(work);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('authEnv carries extraheader via GIT_CONFIG_* env, appended after existing entries', () => {
  const { base, work } = fixture();
  try {
    git(work, 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic xyz');
    const { authEnv } = require(path.join(ROOT, 'scripts/lib/isolated-tip-fetch.js'));
    const env = authEnv(work, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' });
    assert.equal(env.GIT_CONFIG_COUNT, '2');
    assert.equal(env.GIT_CONFIG_KEY_1, 'http.https://github.com/.extraheader');
    assert.equal(env.GIT_CONFIG_VALUE_1, 'AUTHORIZATION: basic xyz');
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }); }
});
