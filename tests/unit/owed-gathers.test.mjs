// BRO-10035: 519 added shows never had their reviews gathered, because both gather slots were taken and nothing retried.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.join(import.meta.dirname, '..', '..');
const { readOwed, addOwed, markSent, settle, overdue } = require('../../scripts/owed-gathers.js');
const { pickOwedSlice } = require('../../scripts/historical-backfill-next.js');

const withDir = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owed-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
};
const LIVE = new Set(Array.from({ length: 200 }, (_, i) => `s${i}`));

test('a sent show leaves the list only when its gather succeeded; a failed or cancelled run owes it again with its date', () => withDir((dir) => {
  addOwed({ s1: '2026-12-01', s2: '2026-12-01', renamed: '2026-12-01' }, '2026-12-01-1', dir);
  addOwed({ s3: '2026-12-05', s1: '2026-12-05' }, '2026-12-05-2', dir);
  assert.deepEqual(readOwed(dir), { s1: '2026-12-01', s2: '2026-12-01', renamed: '2026-12-01', s3: '2026-12-05' });
  markSent(['s1'], 71, dir);
  markSent(['s2'], 72, dir);
  markSent(['s3'], 73, dir);
  assert.deepEqual(readOwed(dir), { renamed: '2026-12-01' });
  assert.deepEqual(overdue(10, Date.parse('2026-12-14'), dir), ['s1', 's2', 'renamed'], 'a sent show still counts as waiting');
  const states = { 71: 'success', 72: 'cancelled', 73: 'running' };
  const r = settle({ runState: (id) => states[id], liveIds: LIVE, today: '2026-12-14', dir });
  assert.deepEqual(r, { gathered: 1, again: 1, removed: 1 });
  assert.deepEqual(readOwed(dir), { s2: '2026-12-01' });
  assert.deepEqual(settle({ runState: () => 'success', liveIds: LIVE, today: '2026-12-15', dir }), { gathered: 1, again: 0, removed: 0 });
  assert.deepEqual(overdue(0, Date.parse('2026-12-20'), dir), ['s2']);
}));

test('backfill sends owed shows first, in order, and skips ids shows.json no longer has', () => {
  assert.deepEqual(pickOwedSlice({ s5: 'd', gone: 'd', s3: 'd', s9: 'd' }, 2, LIVE), { shows: ['s5', 's3'], left: 1 });
  assert.equal(pickOwedSlice({}, 24, LIVE), null);
  assert.equal(pickOwedSlice({ gone: 'd' }, 24, LIVE), null);
});

test('one owed sweep at a time: while the last one runs, neither owed shows nor the regular list are sent', () => withDir((dir) => {
  for (const f of ['scripts/owed-gathers.js', 'scripts/historical-backfill-next.js', 'scripts/backfill-batches.json', 'scripts/lib/cli-help.js', 'scripts/lib/live-show-ids.js']) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  }
  const owedDir = path.join(dir, 'data/audit/owed-gathers');
  const pick = () => {
    const out = path.join(dir, 'out');
    fs.rmSync(out, { force: true });
    execFileSync(process.execPath, ['scripts/historical-backfill-next.js', '--count=2'], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: '' } });
    return Object.fromEntries(fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => l.split('=')));
  };
  addOwed({ s1: '2026-12-01', s2: '2026-12-01', s3: '2026-12-01' }, '2026-12-01-1', owedDir);
  assert.deepEqual(pick(), { shows: 's1,s2', first: 's1', owed: 'true' });
  markSent(['s1', 's2'], 7, owedDir);
  assert.deepEqual(pick(), { shows: '', first: '' });
  settle({ runState: () => 'success', liveIds: LIVE, today: '2026-12-02', dir: owedDir });
  assert.equal(pick().shows, 's3');
  markSent(['s3'], 8, owedDir);
  const regular = pick();
  assert.equal(regular.owed, undefined);
  assert.equal(regular.shows.split(',').length, 2, 'the regular list resumes once nothing is owed');
}));

test('historical-backfill: an owed slice gets the full sweep, and the regular list keeps its cheap one', async () => {
  const { default: yaml } = await import('js-yaml');
  const wf = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/historical-backfill.yml'), 'utf8'));
  const step = wf.jobs.dispatch.steps.find((s) => s.name === 'Dispatch gather-reviews');
  const args = (owed) => withDir((dir) => {
    fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\necho "ARGS $*"\n', { mode: 0o755 });
    const run = step.run.replaceAll('${{ steps.pick.outputs.shows }}', 'a,b').replaceAll('${{ steps.pick.outputs.owed }}', owed);
    const r = spawnSync('bash', ['-e', '-c', run], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: path.join(dir, 'out') } });
    assert.equal(r.status, 0, r.stderr);
    return /ARGS (.*)/.exec(r.stdout)[1];
  });
  assert.match(args('true'), /shows=a,b -f parallel_jobs=10 -f max_tier=3$/);
  assert.match(args(''), /max_tier=2 -f no_sb_serp=true -f spend_purpose=historical-backfill$/);
});

/** A clone of a small repo holding the real scripts, with the dispatcher stubbed to exit `rc`. */
function runGatherOrOwe(rc, { pushFails = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owe-'));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, work);
  for (const f of ['scripts/owed-gathers.js', 'scripts/lib/gather-or-owe.sh', 'scripts/lib/cli-help.js', 'scripts/lib/live-show-ids.js']) {
    fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), path.join(work, f));
  }
  fs.writeFileSync(path.join(work, 'scripts/capped-workflow-dispatch.js'), `console.log('DISPATCH', process.argv.slice(2).join(' ')); process.exit(${rc});`);
  // Another job owes a show between this one's checkout and its push. Its rebase, like the real script's, keeps this side of a conflict.
  const rival = `rm -rf ../other && git clone -q ${origin} ../other && (cd ../other && GITHUB_RUN_ID=1 node scripts/owed-gathers.js --add=rival >/dev/null && git add -A && git commit -qm rival && git push -q origin HEAD:main)`;
  fs.writeFileSync(path.join(work, 'scripts/lib/push-with-retry.sh'), pushFails ? 'exit 1\n' : `${rival} && git pull -q --rebase -X theirs origin main && git push -q origin HEAD:main\n`);
  fs.mkdirSync(path.join(work, 'data/audit/owed-gathers'), { recursive: true });
  fs.writeFileSync(path.join(work, 'data/audit/owed-gathers/2026-12-01-0.json'), '{"shows":{"earlier":"2026-12-01"}}\n');
  git(work, 'add', '-A'); git(work, 'commit', '-qm', 'base'); git(work, 'push', '-q', 'origin', 'HEAD:main');
  try {
    const env = { ...process.env, GITHUB_RUN_ID: '2', GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 't', GIT_CONFIG_KEY_1: 'user.email', GIT_CONFIG_VALUE_1: 't@t', GIT_CONFIG_KEY_2: 'commit.gpgsign', GIT_CONFIG_VALUE_2: 'false' };
    const r = spawnSync('bash', ['scripts/lib/gather-or-owe.sh', 'a-2010,b-2011'], { cwd: work, encoding: 'utf8', env });
    const after = path.join(dir, 'after');
    git(dir, 'clone', '-q', origin, after);
    return { status: r.status, out: r.stdout + r.stderr, owed: Object.keys(readOwed(path.join(after, 'data/audit/owed-gathers'))).sort() };
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

test('gather-or-owe: a free slot gathers now and owes nothing', () => {
  const r = runGatherOrOwe(0);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /DISPATCH --workflow=gather-reviews\.yml -f shows=a-2010,b-2011 -f parallel_jobs=2 -f max_tier=3/);
  assert.deepEqual(r.owed, ['earlier']);
});

test('gather-or-owe: when the gather does not start, the shows are owed on main, and a job owing at the same moment loses nothing', () => {
  for (const rc of [3, 1]) {
    const r = runGatherOrOwe(rc);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.owed, ['a-2010', 'b-2011', 'earlier', 'rival']);
  }
});

test('gather-or-owe: an owed list that did not save fails the step and prints the command', () => {
  const r = runGatherOrOwe(3, { pushFails: true });
  assert.equal(r.status, 1);
  assert.match(r.out, /Rerunning will NOT gather; run: node scripts\/capped-workflow-dispatch\.js .*shows="a-2010,b-2011"/);
});

test('every workflow that adds shows gathers through gather-or-owe', () => {
  const dir = path.join(ROOT, '.github/workflows');
  const bad = fs.readdirSync(dir).filter((f) => f.endsWith('.yml') && f !== 'historical-backfill.yml')
    .filter((f) => /capped-workflow-dispatch\.js --workflow=gather-reviews\.yml/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(bad, [], 'a full cap would drop these shows; use scripts/lib/gather-or-owe.sh');
});
