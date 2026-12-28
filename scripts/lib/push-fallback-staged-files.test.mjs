// BRO-9632: a commit step whose files are not all registered in
// core-data-merge-registry.js cannot use push-with-retry's Git Data API fallback,
// so on a busy main it loses the whole commit. These steps did (runs 52154460252
// and 52130144794); this reads what they really stage and keeps them eligible.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const { disqualifyingPath } = require('./api-fallback-disqualifier-core.js');
const registry = require('./reconcile-merged-json.js');
const m = require('./merge-state-files.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const steps = (file) => Object.values(yaml.load(fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8')).jobs)
  .flatMap((j) => j.steps || []);

// Every data/ path on a `git add` / git-add-existing.sh line of the step's script.
const staged = (run) => run.replace(/\\\n/g, ' ').split('\n').filter((l) => !/^\s*#/.test(l) && /\bgit add\b|git-add-existing\.sh/.test(l))
  .flatMap((l) => l.match(/data\/[\w./-]+/g) || []);

for (const [file, name, min] of [
  ['scrape-new-aggregators.yml', 'Commit Playbill Verdict unmatched-articles audit + candidate staging', 11],
  ['scrape-new-aggregators.yml', 'Commit BWW unmatched-roundups audit', 9],
  ['outlet-listing-poller.yml', 'Commit scraper-spend ledger and feed health', 3],
  ['outlet-listing-poller-window.yml', 'Commit scraper-spend ledger and feed health', 3],
]) {
  test(`${file}: "${name}" can use the push fallback`, () => {
    const step = steps(file).find((s) => s.name === name);
    assert.ok(step, 'step not found: renamed? point this test at the new name');
    const paths = staged(step.run);
    assert.ok(paths.length >= min, `parsed only ${paths.length} staged paths`);
    assert.deepEqual(paths.filter((p) => disqualifyingPath([p], registry)), [],
      'register these in core-data-merge-registry.js (a merge if several workflows write it)');
    assert.equal(step.env?.PUSH_API_FALLBACK_DISABLE, undefined);
  });
}

test('the commits lost on 2026-12-27 are fallback-eligible (tic-daily and hub files are staged by earlier steps)', () => {
  const lost = ['hub-run-dates.json', 'last-promotion-ids.json', 'ob-aggregator-rejections.json', 'ob-promotion-log.jsonl',
    'ob-venue-candidates.json', 'playbill-verdict-unmatched.json', 'tic-daily-added-dc.json', 'tic-daily-added-la.json',
    'tic-daily-added.json', 'tic-daily-seen-dc.json', 'tic-daily-seen-la.json', 'tic-daily-seen.json',
    'outlet-feed-health.json', 'scraper-spend-ledger.jsonl'].map((f) => `data/audit/${f}`);
  assert.equal(disqualifyingPath(lost, registry), null);
});

test('feed health: later check per feed wins, summary lists follow the merged rows', () => {
  const row = (checkedAt, extra) => ({ checkedAt, stale: false, failStreak: 0, latestReviewDate: '2026-12-20', ...extra });
  const base = { generatedAt: '2026-12-27T01:00:00Z', staleDays: 45, stale: [], failing: ['b'], outlets: { a: row('1'), b: row('1', { error: 'x', failStreak: 3 }), gone: row('1') } };
  const ours = { generatedAt: '2026-12-27T02:00:00Z', staleDays: 45, stale: ['a'], failing: ['b'], outlets: { a: row('2', { stale: true }), b: base.outlets.b } };
  const remote = { generatedAt: '2026-12-27T03:00:00Z', staleDays: 45, stale: [], failing: ['c'], outlets: { ...base.outlets, a: row('1'), b: row('3'), c: row('3', { error: 'y', failStreak: 4 }) } };
  const { merged } = m.mergeOutletFeedHealth(ours, remote, base);
  assert.deepEqual(Object.keys(merged.outlets).sort(), ['a', 'b', 'c']);
  assert.deepEqual([merged.stale, merged.failing, merged.generatedAt], [['a'], ['c'], remote.generatedAt]);
  assert.equal(m.mergeOutletFeedHealth(ours, null, null).merged, ours);
  const failed = (at, failStreak) => ({ outlets: { z: row(at, { error: 'x', failStreak }) } });
  assert.equal(m.mergeOutletFeedHealth(failed('5', 3), failed('6', 2), failed('4', 2)).merged.outlets.z.failStreak, 3);
});

test('page-confirm cache: same rules union, changed rules win whole', () => {
  const c = (logic, entries) => ({ note: 'n', logic, entries });
  const base = c('L1', { expired: '1', both: '1' });
  assert.deepEqual(m.mergePageConfirmCache(c('L1', { both: '3', mine: '3' }), c('L1', { expired: '1', both: '2', theirs: '2' }), base).merged.entries,
    { both: '3', theirs: '2', mine: '3' });
  const newer = c('L2', { x: '2' });
  assert.equal(m.mergePageConfirmCache(c('L1', {}), newer, base).merged, newer);
  assert.equal(m.mergePageConfirmCache(newer, c('L1', {}), base).merged, newer);
});

test('tour page classes: a person\'s new row and the vote\'s new row both stay; last promotion keeps ours', () => {
  const base = { _doc: 'd', a: { class: 'event' } };
  assert.deepEqual(m.mergeTourPageClasses({ ...base, vote: { class: 'template' } }, { ...base, a: { class: 'company' }, person: { class: 'event' } }, base).merged,
    { _doc: 'd', a: { class: 'company' }, person: { class: 'event' }, vote: { class: 'template' } });
  assert.equal(m.mergeTourPageClasses({ a: { class: 'template' } }, { a: { class: 'company' } }, null).merged.a.class, 'company');
  const ours = { promoted: [{ id: 'new' }] };
  assert.equal(m.mergeLastPromotion(ours, { generatedAt: '9', promoted: [] }).merged, ours);
});

// The raised cap must reach the fallback's own tip fetch: a git test double makes
// fetch take 4s against a 2s caller cap.
test('push-via-git-api.sh fetches under the raised cap it is handed', (t) => {
  if (spawnSync('sh', ['-c', 'command -v timeout || command -v gtimeout']).status !== 0) return t.skip('no timeout binary');
  const d = makeTmpDir(t, 'fetch-cap-');
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const [remote, a, b, bin] = ['remote.git', 'a', 'b', 'bin'].map((n) => path.join(d, n));
  git(d, 'init', '-q', '--bare', '-b', 'main', remote);
  const commit = (c, f) => { fs.writeFileSync(path.join(c, f), '1\n'); git(c, 'add', '-A'); git(c, 'commit', '-qm', f); };
  git(d, 'clone', '-q', remote, a); commit(a, 'base'); git(a, 'push', '-q', 'origin', 'HEAD:main');
  git(d, 'clone', '-q', remote, b);
  const base = git(b, 'rev-parse', 'HEAD');
  fs.mkdirSync(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = fetch ] && { sleep 4; break; }; done\nexec "${real}" "$@"\n`, { mode: 0o755 });
  commit(a, 'theirs'); git(a, 'push', '-q', 'origin', 'HEAD:main'); commit(b, 'ours');
  const run = (extra) => spawnSync('bash', [path.join(root, 'scripts/lib/push-via-git-api.sh'), 'main', base, '1'], {
    cwd: b, stdio: 'ignore',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_NET_TIMEOUT_SEC: '2', ...extra },
  }).status;
  assert.notEqual(run({}), 0);
  assert.equal(run({ PUSH_API_FETCH_TIMEOUT_SEC: '30' }), 0);
  assert.deepEqual(['ours', 'theirs'].map((f) => git(remote, 'show', `main:${f}`)), ['1', '1']);
});
