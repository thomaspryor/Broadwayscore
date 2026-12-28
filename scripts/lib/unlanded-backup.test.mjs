// BRO-7464: a killed Mac job's commits must reach origin and be named on its card.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { saveUnlandedWork, scanForSecrets, jobsToSave } = require('./unlanded-backup.js');
const her = require('./headless-end-report.js');

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unlanded-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  git(repo, 'remote', 'add', 'origin', origin); git(repo, 'push', '-q', 'origin', 'main'); git(repo, 'fetch', '-q');
  const wt = path.join(repo, '.claude', 'worktrees', 'job-linear-BRO-1-x');
  git(repo, 'worktree', 'add', '-q', '-b', 'job/linear-BRO-1-x', wt);
  const commit = (text) => { fs.writeFileSync(path.join(wt, 'a.txt'), text); git(wt, 'commit', '-qam', `fix ${text.trim()}`); };
  const remote = (ref) => git(root, '--git-dir', origin, 'for-each-ref', '--format=%(objectname)', `refs/heads/${ref}`);
  return { git, origin, repo, wt, commit, remote };
}
const env = {};
const scan = () => {};

test('unlanded commits reach origin under parked/ and the card names the branch', (t) => {
  const s = setup(t);
  s.commit('b\n');
  const r = saveUnlandedWork(s.wt, { scan, env });
  assert.equal(r.saved, true, r.note);
  assert.equal(s.remote('parked/job/linear-BRO-1-x'), s.git(s.wt, 'rev-parse', 'HEAD'));
  assert.equal(s.remote('main'), s.git(s.repo, 'rev-parse', 'main'), 'main is untouched');
  const killed = her.buildEndSummary({ ok: false, stage: 'implementer-error', jobId: 'j', unlandedNote: r.note });
  assert.match(killed, /1 unlanded commit on origin branch parked\/job\/linear-BRO-1-x/);
  assert.doesNotMatch(killed, /may resume/);
  assert.match(her.buildEndSummary({ ok: false, stage: 'timeout', jobId: 'j', unlandedNote: r.note }), /may resume this job/);
  // Saving again is harmless, and later work moves the branch forward.
  s.commit('c\n'); fs.writeFileSync(path.join(s.wt, 'a.txt'), 'draft\n');
  const again = saveUnlandedWork(s.wt, { scan, env });
  assert.match(again.note, /2 unlanded commits.*Uncommitted files/);
  assert.equal(s.remote('parked/job/linear-BRO-1-x'), s.git(s.wt, 'rev-parse', 'HEAD'));
});

test('a secret finding or an unreachable origin keeps the work local and says so', (t) => {
  const s = setup(t);
  s.commit('b\n');
  const leak = saveUnlandedWork(s.wt, { scan: () => { throw new Error('the secret scan did not pass'); }, env });
  assert.equal(leak.saved, false);
  assert.match(leak.note, /exist only on the Mac.*secret scan did not pass/);
  assert.equal(s.remote('parked/job/linear-BRO-1-x'), '', 'nothing was pushed');
  fs.rmSync(s.origin, { recursive: true, maxRetries: 5 });
  assert.match(saveUnlandedWork(s.wt, { scan, env }).note, /exist only on the Mac/);
});

test('nothing is pushed for landed work, a non-job folder, a missing folder, or with the switch off', (t) => {
  const s = setup(t);
  const quiet = (cwd, e = env) => assert.deepEqual(saveUnlandedWork(cwd, { scan, env: e }), { saved: false, already: false, ref: null, note: '' });
  quiet(s.wt); // no commits
  s.commit('b\n');
  quiet(s.wt, { HEADLESS_BACKUP_PUSH_OFF: '1' });
  quiet(s.repo); quiet(null); quiet(`${s.wt}-gone`);
  // Landed by a rebase: same content, another sha.
  fs.writeFileSync(path.join(s.repo, 'a.txt'), 'b\n'); s.git(s.repo, 'commit', '-qam', 'landed'); s.git(s.repo, 'push', '-q', 'origin', 'main'); s.git(s.repo, 'fetch', '-q');
  quiet(s.wt);
  assert.equal(s.remote('parked/job/linear-BRO-1-x'), '');
});

test('the real check refuses a secret, a private file, a range it cannot read and a missing scanner', (t) => {
  const s = setup(t);
  s.commit('b\n');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-gitleaks-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true, maxRetries: 5 }));
  const oldPath = process.env.PATH;
  t.after(() => { process.env.PATH = oldPath; });
  // CI has no gitleaks: a stand-in with the same contract (runs git log itself, exits 1 on a finding, 0 even when it read nothing).
  fs.writeFileSync(path.join(bin, 'gitleaks'), `#!/bin/sh
for a in "$@"; do case "$a" in --log-opts=*) opts="\${a#--log-opts=}";; esac; done
[ -n "$GITLEAKS_READS_NOTHING" ] && { echo "0 commits scanned." >&2; exit 0; }
git log -p $opts > "$0.out"; echo "$(git log --no-merges --diff-filter=AM --format=tformat:x $opts | grep -c x) commits scanned." >&2
if grep -q FAKE_SECRET "$0.out"; then exit 1; fi
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${oldPath}`;
  assert.doesNotThrow(() => scanForSecrets(s.wt));
  s.commit('FAKE_SECRET\n'); s.commit('clean again\n');
  assert.throws(() => scanForSecrets(s.wt), /did not pass/, 'a secret in an earlier commit still counts');
  s.git(s.wt, 'reset', '-q', '--hard', 'HEAD~2');
  process.env.GITLEAKS_READS_NOTHING = '1';
  t.after(() => { delete process.env.GITLEAKS_READS_NOTHING; });
  assert.throws(() => scanForSecrets(s.wt), /read 0 of 1 commits/, 'exit 0 without reading the commits is not a pass');
  delete process.env.GITLEAKS_READS_NOTHING;
  fs.writeFileSync(path.join(s.wt, '.gitignore'), 'private.json\n'); fs.writeFileSync(path.join(s.wt, 'private.json'), '{}');
  s.git(s.wt, 'add', '-f', '.gitignore', 'private.json'); s.git(s.wt, 'commit', '-qm', 'oops');
  assert.throws(() => scanForSecrets(s.wt), /git-ignored/);
  // Deleting it later does not take it out of the pushed history.
  s.git(s.wt, 'rm', '-q', 'private.json'); s.git(s.wt, 'commit', '-qm', 'undo');
  assert.throws(() => scanForSecrets(s.wt), /git-ignored/);
  s.git(s.wt, 'reset', '-q', '--hard', 'HEAD~2');
  // gitleaks does not count a commit that only deletes; that is still a full scan.
  s.git(s.wt, 'rm', '-q', 'a.txt'); s.git(s.wt, 'commit', '-qm', 'delete');
  assert.doesNotThrow(() => scanForSecrets(s.wt));
  s.git(s.wt, 'reset', '-q', '--hard', 'HEAD~1');
  process.env.PATH = fs.mkdtempSync(path.join(bin, 'git-only-'));
  fs.symlinkSync(execFileSync('/bin/sh', ['-c', `PATH='${oldPath}' command -v git`], { encoding: 'utf8' }).trim(), path.join(process.env.PATH, 'git'));
  assert.throws(() => scanForSecrets(s.wt, 'HEAD', { extraPath: '' }), /not installed/);
  process.env.PATH = `${bin}:${oldPath}`;
  s.git(s.repo, 'update-ref', '-d', 'refs/remotes/origin/main');
  assert.throws(() => scanForSecrets(s.wt), /could not be read/);
});

test('the scanned commit is the pushed commit, even when someone commits in between', (t) => {
  const s = setup(t);
  s.commit('b\n');
  const checked = s.git(s.wt, 'rev-parse', 'HEAD');
  const r = saveUnlandedWork(s.wt, { env, scan: (_, sha) => { assert.equal(sha, checked); s.commit('unscanned\n'); } });
  assert.equal(r.saved, true, r.note);
  assert.equal(s.remote('parked/job/linear-BRO-1-x'), checked);
  assert.equal(r.already, false);
  s.git(s.wt, 'reset', '-q', '--hard', checked);
  assert.equal(saveUnlandedWork(s.wt, { scan, env }).already, true);
});

test('jobsToSave: ended jobs of the last 72 hours, once each, retried hourly', () => {
  const now = Date.parse('2026-12-27T12:00:00Z');
  const job = (jobId, hours, event = 'job-failed', cwd = '/w') => ({ jobId, event, cwd, ts: new Date(now - hours * 3600e3).toISOString() });
  const jobs = [job('new', 1), job('old', 80), job('done', 1, 'job-done'), job('running', 1, 'job-spawned'), job('saved', 2), job('tried', 2), job('due', 3, 'job-stranded'), job('nocwd', 1, 'job-failed', null)];
  const notes = { 'saved|save-work': 'done', 'tried|save-work': now - 60e3, 'due|save-work': now - 2 * 3600e3 };
  assert.deepEqual(jobsToSave(jobs, notes, now).map((j) => j.jobId), ['due', 'new']);
});

test('the reconcile sweep retries a failed push and names the branch on the card once', async (t) => {
  const { saveEndedWork } = require('../bsc-reconcile.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unlanded-notes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const now = Date.now();
  const comments = [];
  let result = { saved: false, note: 'only on the Mac' };
  let live = false;
  const tick = (at) => saveEndedWork({ nowMs: at, deps: {
    readEntriesFn: () => [{ jobId: 'j1', taskId: 'linear:BRO-1', event: 'job-failed', cwd: '/w', ts: new Date(now).toISOString() }],
    saveWorkFn: () => result, commentFn: async (id, body) => { comments.push(body); return true; }, cardClosedFn: async () => false,
    readLeaseFn: () => null, leaseLiveFn: () => live, notesPath: path.join(dir, 'notes.json') } });
  live = true;
  assert.equal(await tick(now), null, 'a resumed job is left alone');
  live = false;
  await tick(now);
  assert.equal(comments.length, 0);
  result = { saved: true, already: false, note: 'Work saved: on parked/x.' };
  assert.equal(await tick(now + 60e3), null, 'not before the hour');
  await tick(now + 3601e3);
  await tick(now + 9000e3);
  assert.equal(comments.length, 1);
  assert.ok(comments[0].startsWith(her.MARKER));
  assert.match(comments[0], /parked\/x/);
});

test('a worker that reported before it was killed still gets the branch named', async () => {
  const lsr = require('./linear-session-reporting.js');
  const report = { body: lsr.buildOutcomeCommentBody({ summary: 'x', status: 'paused' }), createdAt: new Date().toISOString() };
  const post = async (type, unlandedNote) => {
    const posted = [];
    const client = { getIssue: async () => ({ state: { type }, comments: { nodes: [report] } }), createComment: async (_, b) => posted.push(b) };
    assert.equal(await her.postEndReportIfMissing({ id: 'I', identifier: 'BRO-1' }, { ok: false, stage: 'timeout', jobId: 'j', unlandedNote }, Date.now() - 60e3, client), 'worker-reported');
    return posted;
  };
  assert.match((await post('started', 'Work saved: on parked/x.'))[0], /parked\/x/);
  assert.equal((await post('started', '')).length, 0);
  assert.equal((await post('completed', 'Work saved: on parked/x.')).length, 0);
});

test('linear-next saves the work before it posts the note', () => {
  const next = fs.readFileSync(new URL('../linear-next.js', import.meta.url), 'utf8');
  const save = next.indexOf('saveUnlandedWork(res.cwd)');
  assert.ok(save > 0 && save < next.indexOf('her.postEndReportIfMissing(issue, res'));
});
