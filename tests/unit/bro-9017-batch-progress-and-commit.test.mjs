// BRO-9017 items 1+2 class guards.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const { isProgressResumable } = require(path.join(ROOT, 'scripts/lib/batch-progress-resume.js'));
const { gitCommit } = require(path.join(ROOT, 'scripts/lib/git-commit-safe.js'));
const { makeTmpDir } = require(path.join(ROOT, 'scripts/lib/tmpdir-for-tests.js'));

function tmpRepo() {
  const d = makeTmpDir(after, 'bro9017-');
  const g = (...a) => execFileSync('git', a, { cwd: d, encoding: 'utf8' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  return { d, g };
}

test('item 1: --stage-deletions stages a deleted tracked file (fails with flag removed)', () => {
  const { d, g } = tmpRepo();
  fs.writeFileSync(path.join(d, 'progress.json'), '{}');
  fs.writeFileSync(path.join(d, 'pending.json'), '{}');
  g('add', '.'); g('commit', '-qm', 'init');
  fs.unlinkSync(path.join(d, 'progress.json'));
  fs.writeFileSync(path.join(d, 'pending.json'), '{"a":1}');
  const helper = path.join(ROOT, 'scripts/lib/git-add-existing.sh');
  spawnSync('bash', [helper, '--stage-deletions', 'pending.json', 'progress.json', 'never-existed.json'], { cwd: d });
  const staged = g('diff', '--cached', '--name-status').trim().split('\n').sort();
  assert.deepEqual(staged, ['D\tprogress.json', 'M\tpending.json']);
});

test('item 1: without the flag a missing tracked file is NOT staged (other callers unchanged)', () => {
  const { d, g } = tmpRepo();
  fs.writeFileSync(path.join(d, 'x.json'), '{}');
  g('add', '.'); g('commit', '-qm', 'init');
  fs.unlinkSync(path.join(d, 'x.json'));
  spawnSync('bash', [path.join(ROOT, 'scripts/lib/git-add-existing.sh'), 'x.json'], { cwd: d });
  assert.equal(g('diff', '--cached', '--name-only').trim(), '');
});

test('item 1: commercial-weekly stages the progress file with --stage-deletions', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/commercial-weekly.yml'), 'utf8');
  assert.match(wf, /git-add-existing\.sh --stage-deletions[^\n]*commercial-batch-progress\.json/);
});

test('item 1: stale progress file is not resumable; fresh one is', () => {
  const now = Date.parse('2026-12-08T00:00:00Z');
  assert.equal(isProgressResumable({ generatedAt: '2026-08-06T00:00:00Z', shows: {} }, now).ok, false);
  assert.equal(isProgressResumable({ generatedAt: '2026-12-07T00:00:00Z', shows: {} }, now).ok, true);
  assert.equal(isProgressResumable({ shows: {} }, now).ok, false);
  assert.equal(isProgressResumable(null, now).ok, false);
});

test('item 1: stale progress file is no longer tracked in git', () => {
  const r = spawnSync('git', ['ls-files', '--error-unmatch', 'data/commercial-batch-progress.json'], { cwd: ROOT });
  assert.notEqual(r.status, 0);
});

test('item 2: gitCommit keeps dollar amounts, backticks and quotes verbatim', () => {
  const { d, g } = tmpRepo();
  fs.writeFileSync(path.join(d, 'a'), '1'); g('add', '.');
  const msg = 'data: Deep research batch — 3 shows, $1.26 spent `x` "q" $(id)';
  gitCommit(msg, { cwd: d });
  assert.equal(g('log', '-1', '--format=%s').trim(), msg);
});

test('item 2 class guard: no script commits through a shell with an interpolated message', () => {
  const out = spawnSync('grep', ['-rnE', 'commit -m "[^"]*\\$\\{', 'scripts', '--include=*.js', '--include=*.mjs', '--include=*.ts', '--exclude=*.test.*'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  // scripts/llm-scoring/index.ts interpolates two integers only; allowlisted.
  const bad = out.split('\n').filter(l => l && !l.includes('llm-scoring/index.ts') && !l.includes('git-commit-safe.js'));
  assert.deepEqual(bad, []);
});
