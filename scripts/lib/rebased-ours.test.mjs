/**
 * BRO-10189: a push race must not lose our rows, nor undo the other writer's.
 * Replays push-core-data's `git rebase -X ours` in a temp repo and runs the real reconcile CLI.
 * Run: node --test scripts/lib/rebased-ours.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { recoverOurs } = createRequire(import.meta.url)('./rebased-ours.js');
const CLI = fileURLToPath(new URL('./reconcile-core-data-registry.js', import.meta.url));
const ACTION = fs.readFileSync(fileURLToPath(new URL('../../.github/actions/push-core-data/action.yml', import.meta.url)), 'utf8');

/** base -> mine and base -> each remote in turn; returns the file as it would be pushed. */
function race(file, base, mine, remotes, { useMine = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rebased-ours-'));
  try {
    const repo = path.join(tmp, 'repo');
    const dir = (d, doc) => { fs.mkdirSync(path.join(tmp, d), { recursive: true }); fs.writeFileSync(path.join(tmp, d, file), text(doc)); return path.join(tmp, d); };
    const text = (doc) => JSON.stringify(doc, null, 2) + '\n';
    fs.mkdirSync(repo);
    const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const commit = (doc, m) => { fs.writeFileSync(path.join(repo, file), text(doc)); git('add', '-A'); git('commit', '-qm', m, '--allow-empty'); };
    git('init', '-qb', 'upstream');
    commit(base, 'base');
    git('checkout', '-qb', 'job');
    commit(mine, 'ours');
    const baseDir = dir('base', base);
    const mineDir = dir('mine', mine);
    for (const remote of remotes) {
      git('checkout', '-q', 'upstream');
      commit(remote, 'remote');
      git('checkout', '-q', 'job');
      git('rebase', '-q', '-X', 'ours', 'upstream');
      execFileSync('node', [CLI, dir('remote', remote), baseDir, ...(useMine ? [mineDir] : [])], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      git('add', '-A');
      git('commit', '-q', '--amend', '--allow-empty', '--no-edit');
    }
    return JSON.parse(fs.readFileSync(path.join(repo, file), 'utf8'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const row = (showId, outlet, assignedScore = 70) => ({ showId, outlet, criticName: `${outlet} critic`, url: `https://${outlet}.test/${showId}`, assignedScore });
const doc = (day, reviews) => ({ _meta: { lastUpdated: `2026-12-${day}T00:00:00Z`, stats: { totalReviews: reviews.length } }, reviews });
const seen = (d) => d.reviews.map((r) => `${r.showId}/${r.outlet}=${r.assignedScore}`).sort();

const A = row('a', 'x');
const Z = row('z', 'x');
const base = doc(29, [A, row('edited', 'x', 50), row('gone', 'x'), Z]);
// We add two Rent reviews; the other writer adds one in the same place, edits one row and removes another.
const mine = doc(31, [A, row('rent', 'p'), row('rent', 'q'), row('edited', 'x', 50), row('gone', 'x'), Z]);
const remote = doc(30, [A, row('other', 'p'), row('edited', 'x', 90), Z]);
const WANT = ['a/x=70', 'edited/x=90', 'other/p=70', 'rent/p=70', 'rent/q=70', 'z/x=70'];

test('both writers keep what they added, edited and removed', () => {
  assert.deepEqual(seen(race('reviews.json', base, mine, [remote])), WANT);
  assert.notDeepEqual(seen(race('reviews.json', base, mine, [remote], { useMine: false })), WANT, 'the race this fixes must still be reproduced here');
});

test('a second race in a row: the newest remote wins what we never touched', () => {
  const second = doc(31, [A, row('other', 'p', 81), Z]); // the edited row is now removed, the new one re-scored
  assert.deepEqual(seen(race('reviews.json', base, mine, [remote, second])), ['a/x=70', 'other/p=81', 'rent/p=70', 'rent/q=70', 'z/x=70']);
});

test('a row we removed stays removed, and a row both scored is the newer job\'s', () => {
  const got = race('reviews.json', base, doc(31, [A, row('edited', 'x', 60), Z]), [doc(30, [A, row('edited', 'x', 90), row('gone', 'x'), Z])]);
  assert.deepEqual(seen(got), ['a/x=70', 'edited/x=60', 'z/x=70']);
});

test('weekly grosses: our week, their correction and their other week all survive', () => {
  const w = (g) => ({ hamilton: { gross: g } });
  const g = (day, weeks) => ({ _meta: { lastUpdated: `2026-12-${day}T00:00:00Z` }, weeks });
  const got = race('grosses-history.json', g(1, { '2026-12-06': w(1), '2026-12-13': w(2) }), g(3, { '2026-12-06': w(1), '2026-12-13': w(2), '2026-12-20': w(3) }), [g(2, { '2026-12-06': w(9), '2026-12-13': w(2), '2026-12-27': w(4) })]);
  assert.deepEqual(Object.fromEntries(Object.entries(got.weeks).map(([k, v]) => [k, v.hamilton.gross]).sort()), { '2026-12-06': 9, '2026-12-13': 2, '2026-12-20': 3, '2026-12-27': 4 });
});

test('audience scores: our update in a conflicting hunk is kept, a stale one never undoes theirs', () => {
  const b = { shows: { a: { score: 1 }, b: { score: 1 }, c: { score: 1 } } };
  const m = { shows: { a: { score: 2 }, b: { score: 1 }, c: { score: 5 } } };
  const r = { shows: { a: { score: 1 }, b: { score: 3 }, c: { score: 7 } } };
  assert.deepEqual(recoverOurs({ base: b, mine: m, remote: r, rebased: r }).shows, { a: { score: 2 }, b: { score: 3 }, c: { score: 7 } });
  assert.equal(recoverOurs({ base: undefined, mine: m, remote: r, rebased: r }), r, 'no base: as before');
});

test('the action keeps our clean copy once, before the push loop, and hands it to both merges', () => {
  const capture = ACTION.indexOf('cp -f "$f" "/tmp/our-core-data/$f"');
  assert.ok(capture > 0 && capture < ACTION.indexOf('for i in 1 2 3 4 5; do'), 'copied before the first try');
  assert.equal(ACTION.split('/tmp/our-core-data/$f').length, 2, 'copied once, never from a merged retry');
  assert.match(ACTION, /reconcile-core-data-registry\.js" \/tmp\/remote-core-data \/tmp\/core-data-snapshot \/tmp\/our-core-data/);
  assert.match(ACTION, /rebased-ours"\)\)\.recoverOurs\(\{ base, mine: ours, remote, rebased: current \}\)/);
  const block = ACTION.match(/ {8}rm -rf \/tmp\/our-core-data[\s\S]*?done < \/tmp\/\.core-data-registry-files\n/)[0];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
  try {
    for (const f of ['reviews.json', 'awards.json']) fs.writeFileSync(path.join(tmp, f), '{}');
    fs.writeFileSync(path.join(tmp, '.core-data-changed-files'), 'reviews.json\n');
    execFileSync('bash', ['-e', '-o', 'pipefail', '-c', block.replaceAll('/tmp/', `${tmp}/`)], { cwd: tmp, env: { ...process.env, GITHUB_WORKSPACE: fileURLToPath(new URL('../../', import.meta.url)) } });
    assert.deepEqual(fs.readdirSync(path.join(tmp, 'our-core-data')), ['reviews.json'], 'only files this job changed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
