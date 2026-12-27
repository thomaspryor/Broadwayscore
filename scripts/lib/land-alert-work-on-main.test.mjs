// RULE21 / BRO-9774: real Git histories, including fresh shallow cron checkouts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { decideLandAlert } = require('./abandoned-land-alert-resolve.js');
const { checkLandAlertWorkOnMain } = require('./land-alert-work-on-main.js');
const REF = 'land/codex-bro-9652';
const NOW = Date.parse('2026-12-22T13:00:00Z');
const alert = { ref: REF, lastSeen: '2026-12-20T18:13:50.044Z' };
const context = { remoteRefs: new Set([REF]), now: NOW, cardStateType: 'started' };
const lines = (changes = {}) => Array.from({ length: 30 }, (_, i) => changes[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GH_TOKEN', 'GITHUB_TOKEN']) delete env[key];

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'land-work-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.hooksPath', '/dev/null');
  git('remote', 'add', 'origin', dir);
  const write = (file, content) => fs.writeFileSync(path.join(dir, file), content);
  const commit = message => { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  write('f.txt', lines());
  const base = commit('base');
  const runGit = args => spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
  const check = (a = alert, c = {}) => checkLandAlertWorkOnMain(a, { ...context, cwd: dir, runGit, ...c });
  return { dir, git, write, commit, base, check, runGit };
}

function twin(t) {
  const r = repo(t);
  r.git('checkout', '-qb', REF);
  r.write('f.txt', lines({ 3: 'landed change' }));
  r.tip = r.commit('original work');
  r.git('checkout', '-q', 'main');
  r.write('f.txt', lines({ 3: 'landed change', 25: 'later main work' }));
  r.commit('same work via unrelated ref');
  return r;
}

function addConflict(t, tipContent, mainContent) {
  const r = repo(t);
  r.git('checkout', '-qb', REF);
  r.write('new file.txt', tipContent);
  r.tip = r.commit('add on original ref');
  r.git('checkout', '-q', 'main');
  r.write('new file.txt', mainContent);
  r.commit('independent add on main');
  return r;
}

test('open card resolves when a different ref landed the work', t => {
  const r = twin(t);
  const workOnMain = r.check();
  assert.equal(workOnMain.onMain, true, workOnMain.reason);
  assert.match(workOnMain.reason, /three-way merge/);
  assert.equal(decideLandAlert(alert, context).resolve, false);
  const result = decideLandAlert(alert, { ...context, workOnMain });
  assert.equal(result.resolve, true, result.reason);
  assert.match(result.reason, /work already on main/);
});

test('0 commits ahead resolves an ancestor even if main later rewrote the file', t => {
  const r = repo(t);
  r.git('branch', REF);
  r.write('f.txt', 'rewritten on main\n');
  r.commit('later rewrite');
  const ev = r.check();
  assert.equal(ev.onMain, true, ev.reason);
  assert.match(ev.reason, /0 commits ahead/);
  assert.equal(decideLandAlert(alert, { ...context, workOnMain: ev }).resolve, true);
});

test('a clean merge that still adds work keeps the alert open', t => {
  const r = twin(t);
  r.git('checkout', '-q', REF);
  r.write('extra.txt', 'not yet landed\n');
  r.commit('extra unlanded work');
  const ev = r.check();
  assert.equal(ev.onMain, false);
  assert.match(ev.reason, /still adds work/);
  assert.equal(decideLandAlert(alert, { ...context, workOnMain: ev }).resolve, false);
});

test('fallback accepts complete added lines in order with later main additions', t => {
  // The reported BRO-9652 shape: an add/add conflict with later ledger entries.
  const r = addConflict(t, '{\n  "landed": true\n}\n', '// later header\n{\n  "landed": true\n  "later": true\n}\n');
  const ev = r.check();
  assert.equal(ev.onMain, true, ev.reason);
  assert.match(ev.reason, /ordered whole-line/);
});

test('fallback refuses reordered, substring-only and duplicate-line matches', async t => {
  for (const [name, tip, main] of [
    ['reordered', 'first\nsecond\n', 'second\nfirst\n'],
    ['substring', 'first\nsecond\n', 'prefix first suffix\nprefix second suffix\n'],
    ['duplicate', 'same\nsame\n', 'same\nother\n'],
  ]) {
    await t.test(name, t => assert.equal(addConflict(t, tip, main).check().onMain, false));
  }
});

test('fallback requires removed lines gone, even if every addition is present', t => {
  const r = repo(t);
  r.git('checkout', '-qb', REF);
  r.write('f.txt', lines({ 3: 'new setting', 25: 'new far setting' }));
  r.commit('replace old settings');
  r.git('checkout', '-q', 'main');
  r.write('f.txt', lines({ 3: 'main rewrite', 25: 'main far rewrite' }) + 'new setting\nnew far setting\nline 3\n');
  r.commit('additions present but old setting survives');
  assert.equal(r.check().onMain, false);
  r.write('f.txt', lines({ 3: 'main rewrite', 25: 'main far rewrite' }) + 'new setting\nnew far setting\n');
  r.commit('old setting removed');
  const ev = r.check();
  assert.equal(ev.onMain, true, ev.reason);
  assert.match(ev.reason, /ordered whole-line/);
});

test('fallback keeps hunk ordering across multiple hunks', t => {
  const r = repo(t);
  r.git('checkout', '-qb', REF);
  r.write('f.txt', lines({ 3: 'first change', 25: 'second change' }));
  r.commit('two hunks');
  r.git('checkout', '-q', 'main');
  r.write('f.txt', lines({ 3: 'second change', 25: 'first change' }));
  r.commit('same lines in wrong order');
  assert.equal(r.check().onMain, false);
});

test('fallback rejects a partial landing in a second file', t => {
  const r = addConflict(t, 'landed\n', 'landed\nlater\n');
  r.git('checkout', '-q', REF);
  r.write('missing.txt', 'missing work\n');
  r.commit('second file');
  assert.equal(r.check().onMain, false);
});

test('fallback verifies file deletion and executable mode, not just text', async t => {
  for (const kind of ['deletion', 'mode']) await t.test(kind, t => {
    const r = addConflict(t, 'landed\n', 'landed\nlater\n');
    r.git('checkout', '-q', REF);
    if (kind === 'deletion') fs.rmSync(path.join(r.dir, 'f.txt'));
    else fs.chmodSync(path.join(r.dir, 'f.txt'), 0o755);
    r.commit(kind);
    assert.equal(r.check().onMain, false);
    r.git('checkout', '-q', 'main');
    if (kind === 'deletion') fs.rmSync(path.join(r.dir, 'f.txt'));
    else fs.chmodSync(path.join(r.dir, 'f.txt'), 0o755);
    r.commit(`land ${kind}`);
    assert.equal(r.check().onMain, true);
  });
});

test('fallback refuses changed binary content', t => {
  const r = addConflict(t, 'first\0second\n', 'first\0second\nlater\n');
  assert.equal(r.check().onMain, false);
});

test('24h boundary is enforced before fetching and when deciding', t => {
  const r = twin(t);
  const workOnMain = r.check();
  const recent = { ...alert, lastSeen: new Date(NOW - 24 * 3600e3 + 1).toISOString() };
  const neverRun = () => { assert.fail('must not fetch an ineligible alert'); };
  assert.equal(r.check(recent, { runGit: neverRun }).onMain, false);
  assert.equal(decideLandAlert(recent, { ...context, workOnMain }).resolve, false);
  const boundary = { ...recent, lastSeen: new Date(NOW - 24 * 3600e3).toISOString() };
  assert.equal(r.check(boundary).onMain, true);
  assert.equal(decideLandAlert(boundary, { ...context, workOnMain }).resolve, true);
});

test('unknown refs, gone refs, invalid names and timestamps never fetch', () => {
  const runGit = () => { assert.fail('must not fetch an ineligible alert'); };
  for (const [a, c] of [
    [alert, { remoteRefs: null }], [alert, { remoteRefs: new Set() }],
    [{ ...alert, lastSeen: 'bad' }, {}], [{ ...alert, lastSeen: new Date(NOW + 1).toISOString() }, {}],
    [{ ...alert, ref: 'land/../bad' }, { remoteRefs: new Set(['land/../bad']) }],
    [alert, { now: NaN }],
  ]) assert.equal(checkLandAlertWorkOnMain(a, { ...context, ...c, runGit }).onMain, false);
  assert.equal(decideLandAlert(alert, { ...context, workOnMain: { onMain: true, ref: 'land/other' } }).resolve, false);
  assert.equal(decideLandAlert(alert, { ...context, remoteRefs: null, workOnMain: { onMain: true, ref: REF } }).resolve, false);
});

test('a failed fetch never reuses stale tracking refs', t => {
  const r = twin(t);
  assert.equal(r.check().onMain, true);
  r.git('branch', '-D', REF);
  const ev = r.check();
  assert.equal(ev.onMain, false);
  assert.match(ev.reason, /fetch failed/);
});

test('Git errors fail closed instead of treating blank output as evidence', t => {
  const r = twin(t);
  for (const command of ['fetch', 'rev-parse', 'rev-list', 'merge-base', 'merge-tree']) {
    const runGit = args => args[0] === command ? { status: 128, stdout: '' } : r.runGit(args);
    assert.equal(r.check(alert, { runGit }).onMain, false, command);
  }
});

test('fallback read errors fail closed', t => {
  const r = addConflict(t, 'first\nsecond\n', 'first\nextra\nsecond\n');
  for (const command of ['diff', 'ls-tree', 'cat-file']) {
    const runGit = args => args[0] === command ? { status: 128, stdout: '' } : r.runGit(args);
    assert.equal(r.check(alert, { runGit }).onMain, false, command);
  }
});

test('a single-branch shallow checkout fetches the live ref by name without GH_TOKEN', t => {
  const r = twin(t);
  const clone = path.join(r.dir, 'shallow');
  r.git('clone', '-q', '--depth=2', '--single-branch', '--branch=main', pathToFileURL(r.dir).href, clone);
  const calls = [];
  const runGit = args => { calls.push(args); return spawnSync('git', args, { cwd: clone, env, encoding: 'utf8' }); };
  assert.equal(runGit(['rev-parse', '--is-shallow-repository']).stdout.trim(), 'true');
  assert.notEqual(runGit(['show-ref', '--verify', `refs/remotes/origin/${REF}`]).status, 0);
  const ev = checkLandAlertWorkOnMain(alert, { ...context, cwd: clone, runGit });
  assert.equal(ev.onMain, true, ev.reason);
  assert.equal(calls.filter(args => args[0] === 'fetch').length, 1);
  assert.ok(calls.some(args => args.includes(`+refs/heads/${REF}:refs/remotes/origin/${REF}`)));
});

test('insufficient shallow history keeps the alert open', t => {
  const r = twin(t);
  const clone = path.join(r.dir, 'shallow');
  r.git('clone', '-q', '--depth=1', '--single-branch', '--branch=main', pathToFileURL(r.dir).href, clone);
  const runGit = args => spawnSync('git', args, { cwd: clone, env, encoding: 'utf8' });
  const ev = checkLandAlertWorkOnMain(alert, { ...context, cwd: clone, runGit });
  assert.equal(ev.onMain, false);
  assert.match(ev.reason, /merge base unavailable/);
});
