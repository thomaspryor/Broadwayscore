// RULE21 BRO-10321: values adopted on an earlier retry are not this run's edits.
// Exercise the real push loop with two remote commits, not just the merger.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { keyedMapMergers } = require('../../scripts/lib/merge-keyed-maps.js');
const root = fileURLToPath(new URL('../../', import.meta.url));
const maps = [
  ['show-score-urls.json', ['shows', '_discoveryAttempts', '_productionMismatch', '_productionMismatchAt']],
  ['image-sources.json', [null]],
  ['playbill-urls.json', ['shows']],
  ['commercial-batch-progress.json', ['shows']],
];
const wrap = (keys, entries) => keys[0] === null ? entries : Object.fromEntries(keys.map(k => [k, entries]));

test('two remote writes during one push preserve the second purge in every keyed map', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-second-rebase-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|PUSH_|GITHUB_|CI$)/.test(k))),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    DISK_PREFLIGHT_FLOOR_GB: '0', PUSH_SKIP_LEDGER: '1', PUSH_SKIP_FAILURE_LEDGER: '1',
    PUSH_API_FALLBACK_DISABLE: '1', PUSH_DEADLINE_SEC: '90', PUSH_FAILURE_LOG: path.join(dir, 'failure.jsonl'),
  };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).trim();
  const origin = path.join(dir, 'origin.git'), writer = path.join(dir, 'writer'), runner = path.join(dir, 'runner');
  const write = (cwd, entries) => {
    fs.mkdirSync(path.join(cwd, 'data'), { recursive: true });
    for (const [file, keys] of maps) fs.writeFileSync(path.join(cwd, 'data', file), JSON.stringify(wrap(keys, entries), null, 2) + '\n'); // test-data-write-guard-allow: disposable git fixtures
  };
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  for (const [key, value] of [['gc.auto', '0'], ['maintenance.auto', 'false'], ['receive.autogc', 'false']]) git(origin, 'config', key, value);
  git(dir, 'clone', '-q', origin, writer);
  write(writer, { stable: 'base', purged: 'base', edited: 'base', deleted: 'base' });
  git(writer, 'add', 'data'); git(writer, 'commit', '-qm', 'base'); git(writer, 'push', '-q', 'origin', 'main');
  git(dir, 'clone', '-q', origin, runner);
  write(runner, { stable: 'base', purged: 'base', edited: 'ours', local: 'ours' });
  git(runner, 'commit', '-qam', 'local edit, delete and addition');
  write(writer, { stable: 'base', purged: 'C1', edited: 'C1', deleted: 'base', adopted: 'C1' });
  git(writer, 'commit', '-qam', 'C1 edits and adds keys'); git(writer, 'push', '-q', 'origin', 'main');
  const c1 = git(writer, 'rev-parse', 'HEAD');

  // A real pre-push hook advances origin only AFTER the first rebase took C1.
  // The resulting non-fast-forward rejection makes this same invocation retry.
  const firstResult = path.join(dir, 'first-result.json');
  fs.writeFileSync(path.join(runner, '.git/hooks/pre-push'), `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync, spawnSync } = require('node:child_process');
if (fs.existsSync(${JSON.stringify(firstResult)})) process.exit(0);
if (spawnSync('git', ['merge-base', '--is-ancestor', ${JSON.stringify(c1)}, 'HEAD']).status !== 0) process.exit(0);
fs.copyFileSync('data/show-score-urls.json', ${JSON.stringify(firstResult)});
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/.test(k)));
Object.assign(env, ${JSON.stringify(Object.fromEntries(Object.entries(env).filter(([k]) => /^GIT_/.test(k))))});
for (const [file, keys] of ${JSON.stringify(maps)}) {
  const entries = { stable: 'C2', edited: 'C2', deleted: 'base', remote: 'C2' };
  const doc = keys[0] === null ? entries : Object.fromEntries(keys.map(k => [k, entries]));
  fs.writeFileSync(${JSON.stringify(writer)} + '/data/' + file, JSON.stringify(doc, null, 2) + '\\n');
}
for (const args of [['commit', '-qam', 'C2 purges adopted keys'], ['push', '-q', 'origin', 'main']]) {
  execFileSync('git', args, { cwd: ${JSON.stringify(writer)}, env, stdio: 'pipe' });
}
`, { mode: 0o755 });
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const result = spawnSync('bash', [path.join(root, 'scripts/lib/push-with-retry.sh'), '3', 'main'], {
    cwd: runner, env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH}` }, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const first = JSON.parse(fs.readFileSync(firstResult, 'utf8'));
  assert.equal(first.shows.purged, 'C1', 'first rebase must adopt the remote edit');
  assert.equal(first.shows.adopted, 'C1', 'first rebase must adopt the remote addition');
  assert.match(result.stdout, /Push succeeded after conflict resolution \(attempt 2\)/);
  for (const [file, keys] of maps) {
    const actual = JSON.parse(git(origin, 'show', `main:data/${file}`));
    await t.test(file, () => {
      assert.deepEqual(actual, wrap(keys, { stable: 'C2', edited: 'ours', local: 'ours', remote: 'C2' }));
    });
  }
});

test('reordered object keys are unchanged values when honoring remote purges and edits', () => {
  const { reconcile } = keyedMapMergers(['shows']);
  const base = { shows: { purged: { url: 'page', detail: { a: 1, b: 2 } }, updated: { a: 1, b: 2 } } };
  const ours = { shows: { purged: { detail: { b: 2, a: 1 }, url: 'page' }, updated: { b: 2, a: 1 } } };
  const remote = { shows: { updated: { a: 3, b: 2 } } };
  assert.deepEqual(reconcile(ours, remote, base).merged, remote);
});

test('DTLI commit step opts into reconciliation when invoking the shared push helper', () => {
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/scrape-dtli-show-score.yml'), 'utf8');
  const step = workflow.split(/^ {6}- /m).find(s => s.startsWith('name: Commit and push\n'));
  assert.ok(step, 'DTLI Commit and push step exists');
  const code = step.replace(/^\s*#.*$/gm, '');
  assert.match(code, /git add data\/show-score-urls\.json/);
  assert.match(code, /PUSH_RECONCILE_MERGED_JSON=1 bash scripts\/lib\/push-with-retry\.sh/);
  assert.doesNotMatch(code, /\bgit(?:_net \d+)? push\b/);
});
