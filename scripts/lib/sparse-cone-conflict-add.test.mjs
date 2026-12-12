// The rebase-conflict resolvers in a sparse review-texts checkout (2026-12-01, The Dead, 1904 lane run 46783799214).
// The lane checks out review-texts sparse (just <show>/) and writes held reviews to _pending/<show>/. When a push
// rebases onto an upstream that changed the same _pending file, the resolvers must stage their pick with
// `git add --sparse`: plain `git add` exits 1 on a path outside the cone, the resolver swallows it, and the path
// stays unmerged. Drives the real CLIs through a real rebase conflict.
// Run: node --test scripts/lib/sparse-cone-conflict-add.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const { makeTmpDir } = createRequire(import.meta.url)('./tmpdir-for-tests.js');

const LIB = path.dirname(new URL(import.meta.url).pathname);
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.com' });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const P = '_pending/show-2026/nysr--s.json';
const review = (fullText, extra = {}) => JSON.stringify({ showId: 'show-2026', outletId: 'nysr', criticName: 'S', fullText, ...extra }, null, 2) + '\n';

// origin has show-2026/ and _pending/show-2026/nysr--s.json; the clone is sparse on show-2026 only.
// `upstream(origin)` moves origin's copy; `local(clone)` commits the workflow's copy; then the clone rebases.
function conflictIn(t, { upstream, local }) {
  const root = fs.realpathSync(makeTmpDir(t, 'sparse-conflict-'));
  const origin = path.join(root, 'origin');
  fs.mkdirSync(path.join(origin, 'show-2026'), { recursive: true });
  fs.mkdirSync(path.join(origin, '_pending', 'show-2026'), { recursive: true });
  git(origin, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(origin, 'show-2026', 'a.json'), review('a'));
  fs.writeFileSync(path.join(origin, P), review('base text'));
  git(origin, 'add', '-A');
  git(origin, 'commit', '-q', '-m', 'init');
  const clone = path.join(root, 'clone');
  git(root, 'clone', '-q', '--sparse', origin, clone);
  git(clone, 'sparse-checkout', 'set', 'show-2026');
  assert.equal(fs.existsSync(path.join(clone, P)), false, 'precondition: the _pending file is outside the cone');
  upstream(origin);
  git(origin, 'commit', '-q', '-am', 'upstream');
  local(clone);
  git(clone, 'commit', '-q', '-m', 'workflow');
  git(clone, 'fetch', '-q', 'origin');
  const r = spawnSync('git', ['rebase', 'origin/main'], { cwd: clone, encoding: 'utf8' });
  assert.notEqual(r.status, 0, 'precondition: the rebase stops on a conflict');
  assert.match(git(clone, 'ls-files', '-u'), /_pending\/show-2026\/nysr--s\.json/);
  return clone;
}
// The workflow's local edit of an out-of-cone file: written + staged the way stage-review-texts.js does.
const writeLocal = (text) => (clone) => {
  fs.mkdirSync(path.join(clone, '_pending', 'show-2026'), { recursive: true });
  fs.writeFileSync(path.join(clone, P), review(text));
  git(clone, 'add', '--sparse', '--', P);
};
const run = (cwd, script, ...args) => spawnSync(process.execPath, [path.join(LIB, script), ...args], { cwd, encoding: 'utf8' });

test('review-json-three-way-merge stages its merge of a _pending/<show>/ file outside the sparse cone', (t) => {
  const clone = conflictIn(t, {
    upstream: (o) => fs.writeFileSync(path.join(o, P), review('base text', { humanReviewNote: 'upstream note' })),
    local: writeLocal('base text, now the full and longer review text'),
  });
  const r = run(clone, 'review-json-three-way-merge.js');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /merge skipped/, r.stderr);
  assert.equal(r.stdout.trim(), P);
  assert.equal(git(clone, 'ls-files', '-u'), '', 'no path left unmerged');
  const staged = JSON.parse(git(clone, 'show', `:0:${P}`));
  assert.equal(staged.humanReviewNote, 'upstream note');
  assert.equal(staged.fullText, 'base text, now the full and longer review text');
});

test('resolve-modify-delete stages a kept _pending/<show>/ file outside the sparse cone', (t) => {
  const clone = conflictIn(t, {
    upstream: (o) => git(o, 'rm', '-q', '--', P),
    local: writeLocal('a real content change to the review text'),
  });
  const r = run(clone, 'resolve-modify-delete.js');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /left unresolved/, r.stderr);
  assert.equal(r.stdout.trim(), `${P}\tkeep`);
  assert.equal(git(clone, 'ls-files', '-u'), '', 'no path left unmerged');
  assert.equal(JSON.parse(git(clone, 'show', `:0:${P}`)).fullText, 'a real content change to the review text');
});
