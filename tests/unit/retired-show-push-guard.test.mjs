// BRO-10327: a show retired mid-job must not come back as an orphan folder.
// Temp git repos and injected ids only: no network, no real review files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { retiredCopyPath, redirectRetired, retiredIdsAtPushTime } = require('../../scripts/lib/retired-show-push-guard');
const { stageReviewTexts } = require('../../scripts/lib/stage-review-texts');
const { checkpointReviewTexts } = require('../../scripts/lib/review-texts-checkpoint');
const { isRecoverablePath, prunable } = require('../../scripts/lib/push-rescue');

const RETIRED = 'gone-show-2025';
const dirs = [];
process.on('exit', () => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })));
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-guard-')); dirs.push(d); return d; };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (repo, rel, body) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), JSON.stringify(body));
};
const staged = (repo) => git(repo, 'diff', '--cached', '--name-only').split('\n').filter(Boolean).sort();
function makeRepo() {
  const repo = tmp();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  write(repo, 'live-show-2026/a--b.json', { fullText: 'x' });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  return repo;
}

test('the stager moves new files of a retired show, and only those', () => {
  const repo = makeRepo();
  write(repo, `${RETIRED}/nyt--x.json`, { n: 1 });
  write(repo, `_pending/${RETIRED}/nyt--y.json`, { n: 2 });
  write(repo, 'live-show-2026/nyt--z.json', { n: 3 });
  stageReviewTexts(repo, { retiredIds: [RETIRED] });
  assert.deepEqual(staged(repo), [`_retired/${RETIRED}/nyt--x.json`, `_retired/${RETIRED}/pending--nyt--y.json`, 'live-show-2026/nyt--z.json']);
  assert.equal(fs.existsSync(path.join(repo, RETIRED, 'nyt--x.json')), false);
});

test('a kept copy is never overwritten, even when only HEAD holds it', () => {
  const repo = makeRepo();
  write(repo, `_retired/${RETIRED}/a--b.json`, { kept: true });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'kept');
  fs.rmSync(path.join(repo, '_retired'), { recursive: true, maxRetries: 10, retryDelay: 50 }); // as a sparse checkout would
  write(repo, `${RETIRED}/a--b.json`, { kept: true });
  assert.deepEqual(redirectRetired(repo, [`${RETIRED}/a--b.json`], { retiredIds: [RETIRED] }).rels, []);
  write(repo, `${RETIRED}/a--b.json`, { kept: false });
  assert.deepEqual(redirectRetired(repo, [`${RETIRED}/a--b.json`], { retiredIds: [RETIRED] }).rels, [`_retired/${RETIRED}/a--b-2.json`]);
});

test('the checkpoint path redirects too and confirms the landing at the new path', () => {
  const origin = tmp();
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const repo = makeRepo();
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  write(repo, `${RETIRED}/nyt--x.json`, { fullText: 'body' });
  const push = path.join(tmp(), 'push.sh');
  fs.writeFileSync(push, 'git push -q origin HEAD:main\n');
  const res = checkpointReviewTexts({
    repoDir: repo, paths: [path.join(repo, RETIRED, 'nyt--x.json')], message: 'm',
    pendingPath: path.join(tmp(), 'pending.json'), pushScript: push, retiredIds: [RETIRED],
  });
  assert.deepEqual(res.landed.map((r) => r.rel), [`_retired/${RETIRED}/nyt--x.json`]);
  assert.deepEqual(res.retired.map((r) => r.from), [`${RETIRED}/nyt--x.json`]);
  assert.equal(git(origin, 'ls-tree', '-r', '--name-only', 'main').includes(`\n${RETIRED}/`), false);
});

test('rescue and replay keep and recognise the moved copy', () => {
  assert.equal(retiredCopyPath('a-2025/x.json'), '_retired/a-2025/x.json');
  assert.equal(retiredCopyPath('_pending/a-2025/x.json'), '_retired/a-2025/pending--x.json');
  assert.equal(retiredCopyPath('_retired/a-2025/x.json'), null);
  assert.equal(isRecoverablePath('_retired/a-2025/x.json'), true);
  const manifest = { refs: [{ ref: 'r', restored: ['a-2025/x.json'], restoredBlobs: { 'a-2025/x.json': 'b1' } }] };
  assert.equal(prunable(manifest, (p) => (p === '_retired/a-2025/x.json' ? 'b1' : null)).length, 1);
  assert.equal(prunable(manifest, (p) => (p === '_retired/a-2025/x.json' ? 'other' : null)).length, 0);
});

test('the ownership gate leaves a restored _retired/ file alone', () => {
  const repo = makeRepo();
  write(repo, 'live-show-2026/a--b.json', { url: 'https://example.com/r', fullText: 'x'.repeat(2000) });
  git(repo, 'commit', '-qam', 'url');
  write(repo, `_retired/${RETIRED}/a--b.json`, { url: 'https://example.com/r', fullText: 'x'.repeat(2000) });
  const gate = path.resolve('scripts/validate-added-review-ownership.js');
  const r = spawnSync(process.execPath, [gate, '--strict'], { cwd: repo, encoding: 'utf8', env: { ...process.env, REVIEW_TEXTS_DIR: repo } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(repo, `_retired/${RETIRED}/a--b.json`)), true);
});

test('the list is read at push time, and falls back with a warning', () => {
  const warnings = [];
  const fresh = retiredIdsAtPushTime({ env: { REVIEW_TEXTS_TOKEN: 't' }, readList: () => [{ id: RETIRED }], warn: (m) => warnings.push(m) });
  assert.deepEqual([...fresh], [RETIRED]);
  const fixture = path.join(tmp(), 'retired.json'); // never the live registry
  fs.writeFileSync(fixture, JSON.stringify([{ id: RETIRED }]));
  process.env.RETIRED_IDS_PATH = fixture;
  assert.deepEqual([...retiredIdsAtPushTime({ env: {}, warn: (m) => warnings.push(m) })], [RETIRED]);
  delete process.env.RETIRED_IDS_PATH;
  assert.match(warnings.join(' '), /local retired list/);
  assert.doesNotMatch(warnings.join(' '), /unreadable/);
  // The registry sits at the ROOT of the core-data repo (CI copies it into data/).
  const src = fs.readFileSync('scripts/lib/retired-show-push-guard.js', 'utf8');
  assert.match(src, /broadway-scorecard-data\/contents\/retired-show-ids\.json'/);
});
