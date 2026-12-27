/**
 * BRO-9627 — finished job worktrees the GC used to keep forever (~11GB on
 * 2026-12-19): an ignored folder holding only links, the opening-night lease
 * cache, core-data copies that are already committed, and a detached HEAD whose
 * commit is on origin/main. Real files that exist nowhere else still keep.
 *
 * Drives the REAL script against a throwaway fixture.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SCRIPT = fileURLToPath(new URL('../gc-merged-worktrees.sh', import.meta.url));
const REPOS_HELPER = fileURLToPath(new URL('../lib/worktree-gc-repos.js', import.meta.url));
const { classifyIgnoredEntry, holdsNoFiles, heldElsewhere, decideIgnoredInputs, committedUpstream, githubMainHeld, answerQueued, resolveExpensiveFacts } = require('../lib/worktree-ignored-inputs.js');

const ROOTS = [];
after(() => { for (const r of ROOTS) fs.rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
function tmpRoot() {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-finished-inputs-')));
  ROOTS.push(t);
  return t;
}
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function write(dir, rel, body) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
}
function commit(cwd, rel, body, msg) {
  write(cwd, rel, body);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}
function initRepo(tmp, name) {
  const origin = path.join(tmp, `${name}.git`);
  const repo = path.join(tmp, name);
  git(tmp, 'init', '-q', '--bare', origin);
  git(tmp, 'init', '-q', repo);
  git(repo, 'config', 'user.email', 't@t.t');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'remote', 'add', 'origin', origin);
  return repo;
}
function age(dir, days) {
  const t = new Date(Date.now() - days * 86400e3);
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) fs.utimesSync(path.join(e.parentPath ?? e.path, e.name), t, t);
  }
}

const REMOVED = ['job-links-only', 'job-lease-cache', 'job-old-core-copy', 'job-detached-landed'];
const KEPT = ['job-edited-core-copy', 'job-scraped-file', 'job-detached-unlanded', 'job-detached-recent',
  'job-detached-locked', 'job-detached-scraped', 'job-detached-lost-commit', 'job-detached-mid-rebase', 'other-detached-landed'];

function buildFixture() {
  const tmp = tmpRoot();
  fs.mkdirSync(path.join(tmp, 'job-leases'));
  const core = initRepo(tmp, 'core');
  commit(core, 'shows.json', '["old"]\n', 'old');
  commit(core, 'shows.json', '["new"]\n', 'new');
  git(core, 'branch', '-M', 'main');
  git(core, 'push', '-q', '-u', 'origin', 'main');
  const repo = initRepo(tmp, 'repo');
  write(repo, '.gitignore', 'data/*.json\ndata/review-texts/\ndata/aggregator-archive/\ndata/opening-night/leases.json\n.claude/\n');
  write(repo, 'data/opening-night/README.md', 'x\n');
  write(repo, 'data/shows.json', '["new"]\n');
  commit(repo, 'src/a.ts', 'a\n', 'seed');
  git(repo, 'branch', '-M', 'main');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  const wts = {};
  for (const name of [...REMOVED, ...KEPT]) {
    wts[name] = path.join(repo, '.claude/worktrees', name);
    if (name.includes('detached')) git(repo, 'worktree', 'add', '-q', '--detach', wts[name], 'main');
    else git(repo, 'worktree', 'add', '-q', '-b', `job/${name}`, wts[name], 'main');
  }
  fs.mkdirSync(path.join(wts['job-links-only'], 'data/review-texts/deep'), { recursive: true });
  fs.symlinkSync(core, path.join(wts['job-links-only'], 'data/review-texts/deep/link')); // a folder WITH files: never followed
  write(wts['job-lease-cache'], 'data/opening-night/leases.json', '{"leases":{}}\n');
  write(wts['job-old-core-copy'], 'data/shows.json', '["old"]\n');
  write(wts['job-edited-core-copy'], 'data/shows.json', '["edited, committed nowhere"]\n');
  write(wts['job-scraped-file'], 'data/aggregator-archive/x/page.html', '<p>only copy</p>\n');
  write(wts['job-detached-scraped'], 'data/aggregator-archive/x/page.html', '<p>only copy</p>\n');
  commit(wts['job-detached-unlanded'], 'src/u.ts', 'u\n', 'never landed');
  // Committed, then HEAD moved back to main: only the worktree's reflog names that commit.
  commit(wts['job-detached-lost-commit'], 'src/l.ts', 'l\n', 'reflog only');
  git(wts['job-detached-lost-commit'], 'reset', '-q', '--hard', 'origin/main');
  fs.mkdirSync(path.join(git(wts['job-detached-mid-rebase'], 'rev-parse', '--absolute-git-dir'), 'rebase-merge'));
  git(repo, 'worktree', 'lock', wts['job-detached-locked']);
  for (const name of [...REMOVED, ...KEPT]) if (name !== 'job-detached-recent') age(wts[name], 5);
  return { tmp, repo, core, wts };
}

function runGc(fx, args = [], extra = {}) {
  const env = {
    ...process.env,
    WORKTREE_GC_LOG: path.join(fx.tmp, 'gc.log'),
    WORKTREE_GC_LOCK_DIR: path.join(fx.tmp, 'gc.lock'),
    WORKTREE_GC_REPOS_JSON: JSON.stringify([{ name: 'fx', path: fx.repo, worktreeDir: '.claude/worktrees', buildArtifactDirs: [] }]),
    WORKTREE_GC_CORE_DATA_DIR: fx.core,
    WORKTREE_GC_DISK_FLOOR_GB: '0',
    WORKTREE_GC_HEADROOM_FLOOR_GB: '0',
    WORKTREE_GC_SCRATCHPAD_STALE_DAYS: '9999',
    BSC_JOB_LEASE_ROOT: path.join(fx.tmp, 'job-leases'),
    ...extra,
  };
  const names = execFileSync('node', [REPOS_HELPER, '--list'], { encoding: 'utf8', env }).trim().split('\n').map((l) => l.split('\t')[0]);
  assert.deepEqual(names, ['fx'], 'refusing to run the GC outside the fixture');
  return execFileSync('bash', [SCRIPT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env, timeout: 240000 });
}
const removedIn = (out, names) => names.filter((n) => new RegExp(`\\] (WOULD-REMOVE|WOULD-REMOVE-DETACHED|REMOVE|REMOVE-DETACHED)\\s+\\[fx\\] ${n} `).test(out));

test('finished worktrees go, anything with a real local file or unlanded commit stays (dry run = real run)', () => {
  const fx = buildFixture();
  const all = [...REMOVED, ...KEPT];
  const off = runGc(fx, ['--dry-run'], { WORKTREE_GC_DETACHED_JOBS: '0' });
  assert.ok(!removedIn(off, all).includes('job-detached-landed'), 'kill switch');
  const dry = runGc(fx, ['--dry-run']);
  assert.deepEqual(removedIn(dry, all), REMOVED, dry);
  assert.ok(all.every((n) => fs.existsSync(fx.wts[n])), 'dry run deletes nothing');
  assert.match(dry, /job-old-core-copy — discards copies already committed upstream: data\/shows\.json/);
  const real = runGc(fx);
  assert.deepEqual(removedIn(real, all), REMOVED, real);
  for (const n of REMOVED) assert.ok(!fs.existsSync(fx.wts[n]), `${n} removed`);
  for (const n of KEPT) assert.ok(fs.existsSync(fx.wts[n]), `${n} kept`);
  assert.equal(fs.readFileSync(path.join(fx.core, 'shows.json'), 'utf8'), '["new"]\n', 'a linked folder is untouched');
});

test('detached: an unanswerable landed check or a live lease keeps it', () => {
  const fx = buildFixture();
  // No origin/main to compare with: landing-verify cannot say landed.
  git(fx.repo, 'update-ref', '-d', 'refs/remotes/origin/main');
  git(fx.repo, 'remote', 'set-url', 'origin', path.join(fx.tmp, 'gone.git'));
  assert.ok(!removedIn(runGc(fx), ['job-detached-landed']).length);
  assert.ok(fs.existsSync(fx.wts['job-detached-landed']));

  const fx2 = buildFixture();
  const lease = path.join(fx2.tmp, 'job-leases', 'x');
  fs.mkdirSync(lease);
  fs.writeFileSync(path.join(lease, 'lease.json'), '{torn'); // unreadable lease = treated as live
  runGc(fx2);
  assert.ok(fs.existsSync(fx2.wts['job-detached-landed']));
});

test('detached: a "still detached?" probe that fails or times out keeps it', () => {
  const fx = buildFixture();
  const bin = path.join(fx.tmp, 'bin');
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  write(bin, 'git', `#!/bin/sh\ncase " $* " in *" symbolic-ref "*) exit 124 ;; esac\nexec "${realGit}" "$@"\n`);
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  runGc(fx, [], { PATH: `${bin}:${process.env.PATH}` });
  assert.ok(fs.existsSync(fx.wts['job-detached-landed']), 'kept');
  assert.ok(!fs.existsSync(fx.wts['job-links-only']), 'the run itself worked');
});

test('detached and idle-unmerged: a file held open by a process elsewhere keeps the worktree', async () => {
  const fx = buildFixture();
  const idle = path.join(fx.repo, '.claude/worktrees/idle-unmerged');
  git(fx.repo, 'worktree', 'add', '-q', '-b', 'idle-unmerged', idle, 'main');
  commit(idle, 'src/i.ts', 'i\n', 'unmerged');
  age(idle, 30);
  const held = [fx.wts['job-detached-landed'], idle];
  // cwd outside the worktrees: only the open file gives them away.
  const child = spawn('tail', ['-f', ...held.map((w) => path.join(w, 'src/a.ts'))], { cwd: fx.tmp, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((r) => child.stdout.once('data', r));
    runGc(fx, [], { PATH: process.env.PATH.split(':').filter((d) => !/sbin$/.test(d)).join(':') });
    for (const w of held) assert.ok(fs.existsSync(w), `${w} kept while open`);
  } finally { child.kill(); await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once('exit', r))); }
  const after = runGc(fx);
  for (const w of held) assert.ok(!fs.existsSync(w), `${w} removed once closed:\n${after}`);
});

test('holdsNoFiles: links are not followed; any real file, or a tree over the cap, keeps', () => {
  const t = tmpRoot();
  fs.mkdirSync(path.join(t, 'd/e'), { recursive: true });
  write(t, 'target/real.txt', 'x');
  fs.symlinkSync(path.join(t, 'target'), path.join(t, 'd/e/l'));
  assert.equal(holdsNoFiles(path.join(t, 'd')), true);
  assert.equal(holdsNoFiles(path.join(t, 'd'), 1), false, 'over the cap');
  write(t, 'd/e/.DS_Store', '');
  assert.equal(holdsNoFiles(path.join(t, 'd')), false);
  assert.equal(holdsNoFiles(path.join(t, 'missing')), false);
});

// BRO-9646: on 2026-12-20 two LBO roundup pages (pushed upstream) kept two
// landed job worktrees (~2.7GB) while the Mac sat under 30GB free. Proof is
// bytes only: no URL matching, no "empty stub" shortcut.
function reviewTextsFixture() {
  const t = tmpRoot();
  const rt = initRepo(t, 'rt');
  commit(rt, 'aggregator-archive/lbo-roundups/pushed.html', '<html>pushed</html>', 'p');
  commit(rt, 'show-a/thestage--named.json', '{"url":"https://thestage.co.uk/r","fullText":""}', 'named');
  git(rt, 'branch', '-M', 'main');
  git(rt, 'push', '-q', '-u', 'origin', 'main');
  commit(rt, 'aggregator-archive/lbo-roundups/unpushed.html', '<html>local</html>', 'l');
  write(rt, 'aggregator-archive/lbo-roundups/untracked.html', '<html>wt only</html>');
  const main = path.join(t, 'main');
  write(main, 'data/finances/q.json', '{}');
  write(main, 'data/aggregator-archive/lbo-roundups/in-main.html', '<html>main</html>');
  const wt = path.join(t, 'wt');
  return { t, rt, main, wt };
}

test('heldElsewhere: review-texts/archive need the blob on the clone\'s origin/main; other dirs need a real main copy outside the worktree', () => {
  const { rt, main, wt } = reviewTextsFixture();
  const opts = { mainCheckout: main, reviewTextsDir: rt };
  const aa = path.join(wt, 'data/aggregator-archive');
  write(wt, 'data/aggregator-archive/lbo-roundups/pushed.html', '<html>pushed</html>');
  assert.equal(heldElsewhere(aa, 'data/aggregator-archive/', opts), true, 'blob on origin/main');
  for (const [name, body, why] of [
    ['unpushed.html', '<html>local</html>', 'committed locally, not on origin/main'],
    ['untracked.html', '<html>wt only</html>', 'only in the clone working tree'],
    ['in-main.html', '<html>main</html>', 'main\'s archive copy is not proof for a mapped path'],
    ['pushed.html', '<html>edited</html>', 'different bytes'],
  ]) {
    const extra = path.join(aa, 'lbo-roundups', `x-${name}`);
    write(wt, `data/aggregator-archive/lbo-roundups/x-${name}`, body);
    if (name === 'pushed.html') { fs.rmSync(extra); write(wt, 'data/aggregator-archive/lbo-roundups/pushed.html', body); }
    else { fs.renameSync(extra, path.join(aa, 'lbo-roundups', name)); }
    assert.equal(heldElsewhere(aa, 'data/aggregator-archive/', opts), false, why);
    if (name !== 'pushed.html') fs.rmSync(path.join(aa, 'lbo-roundups', name));
  }

  // The 2026-12-20 BRO-8640 case: an Unknown-critic stub whose URL a named
  // upstream file holds. It may carry fields the twin lacks, so it keeps.
  write(wt, 'data/review-texts/show-a/thestage--unknown.json', '{"url":"https://thestage.co.uk/r","fullText":"","humanReviewScore":70}');
  assert.equal(heldElsewhere(path.join(wt, 'data/review-texts'), 'data/review-texts/', opts), false, 'URL twin is not proof');
  fs.rmSync(path.join(wt, 'data/review-texts/show-a/thestage--unknown.json'));
  write(wt, 'data/review-texts/show-a/thestage--named.json', '{"url":"https://thestage.co.uk/r","fullText":""}');
  assert.equal(heldElsewhere(path.join(wt, 'data/review-texts'), 'data/review-texts/', opts), true, 'exact pushed bytes');

  const fin = path.join(wt, 'data/finances');
  write(wt, 'data/finances/q.json', '{}');
  assert.equal(heldElsewhere(fin, 'data/finances/', opts), true, 'unmapped dir identical to a real main file');
  write(wt, 'data/finances/r.json', '{"only":"here"}');
  assert.equal(heldElsewhere(fin, 'data/finances/', opts), false, 'a file main lacks keeps');
  fs.rmSync(path.join(fin, 'r.json'));
  fs.rmSync(path.join(main, 'data/finances/q.json'));
  fs.symlinkSync(path.join(fin, 'q.json'), path.join(main, 'data/finances/q.json'));
  assert.equal(heldElsewhere(fin, 'data/finances/', opts), false, 'main copy that links back into the worktree proves nothing');

  assert.equal(heldElsewhere(aa, 'data/aggregator-archive/', { ...opts, reviewTextsDir: '' }), false, 'no clone keeps');
  assert.equal(heldElsewhere(aa, 'data/aggregator-archive/', { ...opts, deadline: Date.now() - 1 }), false, 'out of time keeps');
  assert.equal(heldElsewhere(aa, 'data/aggregator-archive/', { ...opts, max: 1 }), false, 'over the entry cap keeps');
  assert.equal(heldElsewhere(path.join(wt, 'missing'), 'data/missing/', opts), false);
});

test('heldElsewhere is wired: a pushed archive dir no longer blocks and is logged, an unpushed file still does', () => {
  const { rt, main, wt } = reviewTextsFixture();
  write(wt, 'data/aggregator-archive/lbo-roundups/pushed.html', '<html>pushed</html>');
  const items = () => [{ entry: 'data/aggregator-archive/', facts: {} }];
  const ok = resolveExpensiveFacts(wt, items(), { mainCheckout: main, reviewTextsDir: rt, coreDataDir: '' });
  assert.deepEqual(decideIgnoredInputs(ok), { safe: true, blocker: null, discardedCopies: [], committedCopies: [], heldCopies: ['data/aggregator-archive/'] });
  write(wt, 'data/aggregator-archive/lbo-roundups/new.html', '<html>scraped, unpushed</html>');
  const kept = resolveExpensiveFacts(wt, items(), { mainCheckout: main, reviewTextsDir: rt, coreDataDir: '' });
  assert.equal(decideIgnoredInputs(kept).blocker, 'data/aggregator-archive/');
});

test('committedUpstream: origin/main only, top-level data/*.json only, any failure keeps', () => {
  const t = tmpRoot();
  const core = initRepo(t, 'core');
  commit(core, 'shows.json', 'pushed\n', 'p');
  git(core, 'branch', '-M', 'main');
  git(core, 'push', '-q', '-u', 'origin', 'main');
  commit(core, 'shows.json', 'local only\n', 'l');
  write(t, 'a', 'pushed\n');
  write(t, 'b', 'local only\n');
  assert.equal(committedUpstream(path.join(t, 'a'), 'data/shows.json', core, 15000), true);
  assert.equal(committedUpstream(path.join(t, 'b'), 'data/shows.json', core, 15000), false, 'not pushed');
  assert.equal(committedUpstream(path.join(t, 'a'), 'data/other.json', core, 15000), false, 'other path');
  assert.equal(committedUpstream(path.join(t, 'a'), 'data/finances/shows.json', core, 15000), false);
  assert.equal(committedUpstream(path.join(t, 'a'), 'data/shows.json', core, 0), false, 'no budget left');
  assert.equal(committedUpstream(path.join(t, 'a'), 'data/shows.json', path.join(t, 'nope'), 15000), false);
  assert.equal(classifyIgnoredEntry('data/finances/q.json', { committedUpstream: true }), null);
  const items = [{ entry: 'data/shows.json', facts: {} }];
  resolveExpensiveFacts(t, items, { coreDataDir: core, budgetMs: 0 });
  assert.deepEqual(items[0].facts, {}, 'spent budget probes nothing, so it keeps');
});

test('shallow core clone: the check only queues, GitHub answers later, a failure stays queued', () => {
  const t = tmpRoot();
  const core = initRepo(t, 'core');
  commit(core, 'shows.json', 'old\n', 'o');
  git(core, 'branch', '-M', 'main');
  commit(core, 'shows.json', 'new\n', 'n');
  git(core, 'push', '-q', '-u', 'origin', 'main');
  const shallow = path.join(t, 'shallow');
  git(t, 'clone', '-q', '-b', 'main', '--depth', '1', `file://${path.join(t, 'core.git')}`, shallow);
  for (const f of ['old', 'edited']) write(t, f, `${f}\n`);
  const check = (f, rel = 'shows.json') => committedUpstream(path.join(t, f), `data/${rel}`, shallow, 15000);
  const file = path.join(shallow, '.git/gc-upstream-answers.json');
  const age = (days) => fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8'))).map(([k, a]) => [k, { ...a, t: Date.now() - days * 86400e3 }]))));

  assert.equal(check('old'), false, 'not known yet: keep');
  assert.equal(check('edited'), false);
  const asked = [];
  const oldSha = git(core, 'hash-object', path.join(t, 'old'));
  const ask = (sha, rel, until) => { asked.push([sha, rel]); assert.ok(until === null || Date.parse(until) > Date.now()); return sha === oldSha; };
  assert.deepEqual(answerQueued({ coreDataDir: shallow, ask: () => { throw new Error('offline'); } }), { asked: 0, held: 0, queued: 2 });
  assert.equal(check('old'), false, 'GitHub down keeps');
  assert.deepEqual(answerQueued({ coreDataDir: shallow, ask }), { asked: 2, held: 1, queued: 0 });
  assert.deepEqual(asked[0], [oldSha, 'shows.json']);
  assert.equal(asked.length, 3, 'a no is checked once more up to today');
  assert.equal(check('old'), true);
  assert.equal(check('edited'), false, 'on no commit: keep');
  assert.equal(check('old', 'other.json'), false, 'the yes is for that path only');
  fs.writeFileSync(path.join(t, 'old'), 'changed since\n');
  assert.equal(check('old'), false, 'the yes is for those bytes only');
  fs.writeFileSync(path.join(t, 'old'), 'old\n');
  age(2);
  assert.equal(check('old'), true, 'a yes stands');
  assert.equal(check('edited'), false);
  assert.deepEqual(answerQueued({ coreDataDir: shallow, ask: () => false }), { asked: 1, held: 0, queued: 0 }, 'a no is asked again after a day');
  // A full clone answers for itself and queues nothing.
  assert.equal(committedUpstream(path.join(t, 'edited'), 'data/shows.json', core, 15000), false);
  assert.ok(!fs.existsSync(path.join(core, '.git/gc-upstream-answers.json')));
});

test('githubMainHeld: only a commit on main holding the blob at that path counts', () => {
  const page = (oids, next) => ({ repository: { ref: { target: { history: { nodes: oids.map((oid) => ({ tree: { entries: [{ name: 'other.json', oid: 'other' }, ...(oid ? [{ name: 'x.json', oid }] : [])] } })), pageInfo: { hasNextPage: Boolean(next), endCursor: next || null } } } } } });
  const gq = (v) => (v.a ? page(['c'], null) : page(['a', null, 'b'], 'cur'));
  const held = (sha, ms = 9000, q = gq) => githubMainHeld(sha, 'x.json', null, ms, q);
  assert.equal(held('b'), true);
  assert.equal(held('c'), true, 'second page');
  assert.equal(held('zz'), false, 'in no commit on main at this path');
  assert.equal(held('other'), false, 'same bytes under another name');
  assert.equal(held('zz', 9000, () => page(['a'], 'more')), false, 'page cap');
  assert.throws(() => held('a', 0), /out of time/);
});

test('one failing question does not hold up the others, and one run queues them all', () => {
  const t = tmpRoot();
  const core = initRepo(t, 'core');
  for (const f of ['a', 'b', 'c']) commit(core, `${f}.json`, `${f}\n`, f);
  git(core, 'branch', '-M', 'main');
  for (const f of ['a', 'b', 'c']) commit(core, `${f}.json`, `${f}2\n`, f);
  git(core, 'push', '-q', '-u', 'origin', 'main');
  const shallow = path.join(t, 'shallow');
  git(t, 'clone', '-q', '-b', 'main', '--depth', '1', `file://${path.join(t, 'core.git')}`, shallow);
  const items = ['a', 'b', 'c'].map((f) => { write(t, `data/${f}.json`, `${f}\n`); return { entry: `data/${f}.json`, facts: {} }; });
  resolveExpensiveFacts(t, items, { coreDataDir: shallow });
  assert.ok(items.every((i) => i.facts.committedUpstream === false));
  const bad = new Set(['a.json', 'b.json']);
  const ask = (sha, rel) => { if (bad.has(rel)) throw new Error('timed out'); return true; };
  assert.deepEqual(answerQueued({ coreDataDir: shallow, ask }), { asked: 0, held: 0, queued: 3 }, 'two in a row: stop');
  assert.deepEqual(answerQueued({ coreDataDir: shallow, ask }), { asked: 1, held: 1, queued: 2 }, 'the failed pair went to the back');
});
