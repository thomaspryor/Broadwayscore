import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { apiFallbackMergerFor, explicitMergerFor } = require('../../scripts/lib/reconcile-merged-json');
const { SHOW_ID_KEYED_FILES } = require('../../scripts/lib/show-id-keyed-files');

const push = fileURLToPath(new URL('../../scripts/lib/push-with-retry.sh', import.meta.url));
const file = 'data/show-score-urls.json';
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|PUSH_|GITHUB_|CI$)/.test(k))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).trim();
const write = (dir, doc) => { fs.mkdirSync(path.join(dir, 'data'), { recursive: true }); fs.writeFileSync(path.join(dir, file), JSON.stringify(doc, null, 2) + '\n'); }; // test-data-write-guard-allow: dir is a disposable clone under mkdtempSync
// Use the schema registry so a new show-keyed map cannot silently escape this guard.
const maps = SHOW_ID_KEYED_FILES.filter((e) => e.path === file && e.shape === 'map').map((e) => e.keyPath[0]);
const doc = (...ids) => Object.fromEntries(maps.map((key) => [key, Object.fromEntries(ids.map((id) => [id,
  key === '_discoveryAttempts' ? '2026-12-29T01:00:00Z' : key === '_productionMismatchAt' ? '2026-12-29' : `${id}-url`,
]))]));

for (const missingMaps of [false, true]) test(`real push preserves all maps and deletions (initially missing maps: ${missingMaps})`, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'show-score-push-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const origin = path.join(tmp, 'origin.git'), writer = path.join(tmp, 'writer'), runner = path.join(tmp, 'runner');
  git(tmp, 'init', '-q', '--bare', origin);
  for (const [key, value] of [['gc.auto', '0'], ['gc.autoDetach', 'false'], ['maintenance.auto', 'false'], ['receive.autogc', 'false']]) git(origin, 'config', key, value);
  git(tmp, 'init', '-q', '-b', 'main', writer);
  const base = missingMaps ? { shows: {} } : doc('old', 'seed');
  const local = missingMaps ? doc('local') : doc('seed', 'local');
  const remote = missingMaps ? doc('remote') : doc('old', 'seed', 'remote');
  write(writer, base);
  git(writer, 'add', file); git(writer, 'commit', '-qm', 'base'); git(writer, 'remote', 'add', 'origin', origin); git(writer, 'push', '-q', 'origin', 'main');
  git(tmp, 'clone', '-q', '-b', 'main', origin, runner);
  write(runner, local); git(runner, 'commit', '-qam', 'local');
  write(writer, remote); git(writer, 'commit', '-qam', 'remote'); git(writer, 'push', '-q', 'origin', 'main');
  const result = spawnSync('bash', [push, '3', 'main'], { cwd: runner, encoding: 'utf8', timeout: 120000, env: { ...env, PUSH_RECONCILE_MERGED_JSON: '0', PUSH_SKIP_LEDGER: '1', PUSH_SKIP_FAILURE_LEDGER: '1', PUSH_API_FALLBACK_DISABLE: '1', PUSH_DEADLINE_SEC: '90', PUSH_FAILURE_LOG: path.join(tmp, 'failures.jsonl') } });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(git(origin, 'show', `main:${file}`)), missingMaps ? doc('local', 'remote') : doc('seed', 'local', 'remote'));
});

test('API fallback CLI merges all maps and respects a local deletion', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'show-score-api-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const inputs = [doc('seed', 'local'), doc('old', 'seed', 'remote'), doc('old', 'seed')].map((value, i) => {
    const name = path.join(tmp, `${i}.json`);
    fs.writeFileSync(name, JSON.stringify(value));
    return name;
  });
  const cli = fileURLToPath(new URL('../../scripts/lib/push-via-git-api-merge.js', import.meta.url));
  const out = execFileSync(process.execPath, [cli, file, ...inputs], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.deepEqual(JSON.parse(out), doc('seed', 'local', 'remote'));
});

for (const [name, lookup] of [['local reconcile', explicitMergerFor], ['API fallback', apiFallbackMergerFor]]) {
  test(`${name}: missing maps in readable documents are empty maps`, () => {
    const merge = lookup(file).merge;
    assert.deepEqual(merge({ _meta: { version: 1 } }, doc('remote'), {}).merged, { _meta: { version: 1 }, ...doc('remote') });
    assert.deepEqual(merge(doc('local'), doc('remote'), {}).merged, doc('local', 'remote'));
    assert.deepEqual(merge({}, doc('old'), doc('old')).merged, {});
    assert.deepEqual(merge({}, {}, {}).merged, {});
  });
  test(`${name}: existing maps honor local deletes and keep unrelated metadata`, () => {
    const local = { ...doc('local'), _meta: { version: 2 }, note: 'keep' };
    assert.deepEqual(lookup(file).merge(local, doc('old', 'remote'), doc('old')).merged,
      { ...doc('local', 'remote'), _meta: { version: 2 }, note: 'keep' });
  });
}

test('local reconcile takes one-sided remote edits and changes nothing without a readable base', () => {
  const merge = explicitMergerFor(file).merge;
  const local = doc('local');
  assert.deepEqual(merge(local, doc('remote'), undefined).merged, local);
  const remote = Object.fromEntries(maps.map((key) => [key, { local: 'changed remotely' }]));
  assert.deepEqual(merge(local, remote, doc('local')).merged, remote);
  assert.deepEqual(merge(local, doc(), doc('local')).merged, doc());
  assert.equal(merge.requiresTrueBase, true);
});

test('API fallback honors remote deletes and updates on untouched keys', () => {
  const merge = apiFallbackMergerFor(file).merge;
  assert.deepEqual(merge(doc('old', 'local'), doc('remote'), doc('old')).merged, doc('local', 'remote'));
  assert.deepEqual(merge(doc('old'), {}, doc('old')).merged, doc());
  const remote = Object.fromEntries(maps.map((key) => [key, { old: 'changed remotely' }]));
  assert.deepEqual(merge(doc('old'), remote, doc('old')).merged, remote);
});

test('API fallback without a base keeps both sides, and real same-key conflicts fail closed', () => {
  const merge = apiFallbackMergerFor(file).merge;
  assert.deepEqual(merge(doc('local'), doc('remote'), undefined).merged, doc('local', 'remote'));
  assert.throws(() => merge({ shows: { x: 'local' } }, { shows: { x: 'remote' } }, { shows: { x: 'base' } }), /conflict/);
  assert.throws(() => merge({ shows: [] }, { shows: {} }, {}), /object map/);
});

for (const [cousin, under] of [['image-sources.json', null], ['playbill-urls.json', 'shows'], ['commercial-batch-progress.json', 'shows']]) {
  test(`accumulating cousin ${cousin} restores additions and preserves proven deletions on both paths`, () => {
    const wrap = (map) => under ? { [under]: map, lastUpdated: 'local metadata' } : map;
    for (const lookup of [explicitMergerFor, apiFallbackMergerFor]) {
      const entry = lookup(`data/${cousin}`);
      assert.ok(entry, `${cousin} needs a registered merge`);
      const result = entry.merge(wrap({ local: 'L' }), wrap({ old: 'B', remote: 'R' }), wrap({ old: 'B' }));
      assert.deepEqual(result.merged, wrap({ local: 'L', remote: 'R' }));
    }
  });
}
