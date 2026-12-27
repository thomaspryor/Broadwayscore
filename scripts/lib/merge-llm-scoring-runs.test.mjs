// BRO-9632: data/llm-scoring-runs.json must be merged (not overlaid) by the
// Git Data API push fallback, so a concurrent scoring run's row survives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const { mergeLlmScoringRuns } = require('./merge-llm-scoring-runs.js');
const { apiFallbackMergerFor, MANAGED } = require('./reconcile-merged-json.js');
const { disqualifyingPath } = require('./api-fallback-disqualifier-core.js');

const row = (i) => ({ startedAt: `2026-12-19T00:00:${String(i).padStart(2, '0')}.000Z`, processed: i });
const base = [1, 2, 3].map(row);
const ids = (arr) => arr.map((r) => r.processed);

test('keeps the concurrent run row and ours', () => {
  assert.deepEqual(ids(mergeLlmScoringRuns([...base, row(4)], [...base, row(5)], base).merged), [1, 2, 3, 5, 4]);
});

test('tolerates both sides trimming the 100-row cap', () => {
  assert.deepEqual(ids(mergeLlmScoringRuns([...base.slice(1), row(4)], [...base.slice(1), row(5)], base).merged), [2, 3, 5, 4]);
});

test('refuses (throws) on a rewritten run or a missing base', () => {
  // ours corrected run 2 (e.g. show-id rename) while remote appended: keeping both versions double-counts.
  const fixed = { ...row(2), processed: 99 };
  assert.throws(() => mergeLlmScoringRuns([row(1), fixed, row(3)], [...base, row(5)], base), /double-count/);
  assert.throws(() => mergeLlmScoringRuns([...base, row(4)], [...base, row(5)], null));
});

test('our interior retention prunes are not replayed and never conflict', () => {
  // ours pruned run 2 (interior, retention cutoff) and appended 4; remote appended 5.
  assert.deepEqual(ids(mergeLlmScoringRuns([row(1), row(3), row(4)], [...base, row(5)], base).merged), [1, 2, 3, 5, 4]);
  // remote pruned run 1; it stays pruned.
  assert.deepEqual(ids(mergeLlmScoringRuns([...base, row(4)], [row(2), row(3), row(5)], base).merged), [2, 3, 5, 4]);
});

test('re-merge after an amended retry adds nothing twice', () => {
  const once = mergeLlmScoringRuns([...base, row(4)], [...base, row(5)], base).merged;
  assert.deepEqual(ids(mergeLlmScoringRuns(once, [...once, row(6)], base).merged), [1, 2, 3, 5, 4, 6]);
});

test('an absent side stands in for nothing; identical sides need no base', () => {
  assert.deepEqual(ids(mergeLlmScoringRuns([...base, row(4)], null, base).merged), [1, 2, 3, 4]);
  assert.deepEqual(ids(mergeLlmScoringRuns(null, [...base, row(5)], undefined).merged), [1, 2, 3, 5]);
  assert.deepEqual(ids(mergeLlmScoringRuns(base, base, null).merged), [1, 2, 3]);
});

test('registered for the API fallback only: not MANAGED, never disqualifying', () => {
  assert.ok(apiFallbackMergerFor('data/llm-scoring-runs.json'), 'apiFallbackMerge entry missing');
  assert.ok(!MANAGED.some((m) => m.file === 'data/llm-scoring-runs.json'), 'must stay out of the opt-in reconcile sweep');
  const R = require('./reconcile-merged-json.js');
  assert.equal(disqualifyingPath(['data/llm-scoring-runs.json', 'data/collection-state/scoring-progress.json'], R), null);
});

test('push-via-git-api-merge.js CLI merges the file byte-compatibly with the writer', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-runs-merge-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const w = (n, v) => { const p = path.join(d, n); fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); return p; };
  const out = execFileSync(process.execPath, [path.join(here, 'push-via-git-api-merge.js'), 'data/llm-scoring-runs.json',
    w('ours.json', [...base, row(4)]), w('remote.json', [...base, row(5)]), w('base.json', base)], { encoding: 'utf8' });
  assert.equal(out, JSON.stringify([...base, row(5), row(4)], null, 2) + '\n');
});

test('local path: --always reconcile restores the row a clean rebase -X theirs dropped', (t) => {
  const reg = require('./core-data-merge-registry.js');
  assert.ok(reg.alwaysReconcileEntriesFor('public-repo').some((e) => e.file === 'llm-scoring-runs.json'), 'not flagged alwaysReconcile');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-runs-rebase-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const f = path.join(dir, 'data/llm-scoring-runs.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const write = (arr) => fs.writeFileSync(f, JSON.stringify(arr, null, 2) + '\n');
  const read = () => JSON.parse(fs.readFileSync(f, 'utf8'));
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  write(base); git('add', '-A'); git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD').trim();
  git('checkout', '-qb', 'local'); write([...base, row(4)]); git('commit', '-qam', 'ours');
  git('checkout', '-q', 'main'); write([...base, row(5)]); git('commit', '-qam', 'concurrent run');
  git('checkout', '-q', 'local'); git('rebase', '-X', 'theirs', 'main');
  assert.deepEqual(ids(read()), [1, 2, 3, 4], 'precondition: -X theirs silently dropped the concurrent row');
  execFileSync(process.execPath, [path.join(here, 'reconcile-merged-json.js'), 'main', '--always'],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PUSH_RECONCILE_BASE: baseSha } });
  assert.deepEqual(ids(read()), [1, 2, 3, 5, 4]);
  // No true base: skip (today's behaviour), never guess.
  write([...base, row(4)]);
  execFileSync(process.execPath, [path.join(here, 'reconcile-merged-json.js'), 'main', '--always'],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PUSH_RECONCILE_BASE: '' } });
  assert.deepEqual(ids(read()), [1, 2, 3, 4]);
});

test('API fallback end to end: push-via-git-api.sh merges the run log instead of overlaying it', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-runs-api-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.t' };
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const origin = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  const runner = path.join(tmp, 'runner');
  const write = (dir, arr) => {
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data/llm-scoring-runs.json'), JSON.stringify(arr, null, 2) + '\n');
  };
  g(tmp, 'init', '-q', '--bare', origin);
  g(tmp, 'init', '-q', '-b', 'main', seed);
  write(seed, base);
  g(seed, 'add', '-A'); g(seed, 'commit', '-q', '-m', 'base');
  g(seed, 'push', '-q', origin, 'main');
  g(tmp, 'clone', '-q', '--branch', 'main', origin, runner);
  const baseSha = g(runner, 'rev-parse', 'HEAD').trim();
  write(runner, [...base, row(4)]);
  g(runner, 'commit', '-q', '-am', 'our scoring run');
  write(seed, [...base, row(5)]);
  g(seed, 'commit', '-q', '-am', 'concurrent scoring run');
  g(seed, 'push', '-q', origin, 'main');
  // Pass-through `timeout` shim (GNU shape `timeout -k 10 <secs> cmd...`), as push-via-git-api.test.mjs uses.
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'timeout'), '#!/bin/bash\nshift 3\nexec "$@"\n');
  fs.chmodSync(path.join(bin, 'timeout'), 0o755);
  execFileSync('bash', [path.join(here, 'push-via-git-api.sh'), 'main', baseSha, '3'], {
    cwd: runner, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, PATH: `${bin}:${process.env.PATH}`, PUSH_API_TIMEOUT_BACKOFF_BASE_SEC: '0', PUSH_API_TIMEOUT_BACKOFF_MAX_SEC: '0' },
  });
  const landed = JSON.parse(g(origin, 'show', 'main:data/llm-scoring-runs.json'));
  assert.deepEqual(ids(landed), [1, 2, 3, 5, 4], 'the concurrent run row must survive the fallback push');
});

test('BRO-10090: merged rows are slimmed and pruned, so a push cannot bring the bulk back', () => {
  const { appendRunSummary } = require('./llm-scoring-cost-recording.js');
  const validation = [{ showId: 'a-2026', hasDisagreement: true }, { showId: 'b-2026', hasDisagreement: false }];
  const at = (min) => new Date(Date.parse('2026-12-20T00:00:00Z') + min * 60000).toISOString();
  // 150 runs on Dec 20, one with the old full list; ours adds a Dec 27 run, remote another.
  const base = Array.from({ length: 150 }, (_, i) => ({ startedAt: at(i), completedAt: at(i + 1), runId: `r${i}`, source: 'index', costUsd: 1, logKeepsSince: at(0), ...(i === 149 ? { validation } : {}) }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-merge-'));
  try {
    const f = path.join(dir, 'runs.json');
    const side = (runId, day) => {
      fs.writeFileSync(f, JSON.stringify(base));
      return appendRunSummary({ startedAt: day, completedAt: day, runId, source: 'index', costUsd: 1 }, { runsLogPath: f });
    };
    const ours = side('ours', '2026-12-27T10:00:00.000Z');
    const remote = [...base, { startedAt: 'x', completedAt: '2026-12-27T09:00:00.000Z', runId: 'remote', source: 'index', costUsd: 1, logKeepsSince: '2026-12-26T00:00:00.000Z' }];
    const { merged } = mergeLlmScoringRuns(ours, remote, base);
    assert.equal(merged.length, 100);
    assert.deepEqual(merged.slice(-2).map((r) => r.runId), ['remote', 'ours']);
    assert.ok(merged.every((r) => !r.validation));
    assert.deepEqual(merged.find((r) => r.runId === 'r149').validationSummary, { shows: 2, disagreements: 1 });
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('BRO-10090: the day before yesterday survives writes and merges, so the spend job can re-measure it', () => {
  const { appendRunSummary, sumCostUsdForUtcDay } = require('./llm-scoring-cost-recording.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-d2-'));
  try {
    const f = path.join(dir, 'runs.json');
    fs.writeFileSync(f, '[]');
    let runs = [];
    // A run every 10 minutes from Dec 23 to Dec 27 00:00: 144 a day, over the 100-row floor.
    for (let t = Date.parse('2026-12-23T00:00:00Z'); t <= Date.parse('2026-12-27T00:00:00Z'); t += 600000) {
      const iso = new Date(t).toISOString();
      const base = runs;
      fs.writeFileSync(f, JSON.stringify(base));
      runs = mergeLlmScoringRuns(appendRunSummary({ startedAt: iso, completedAt: iso, runId: iso, source: 'index', costUsd: 1 }, { runsLogPath: f }), base, base).merged;
    }
    const day = sumCostUsdForUtcDay(runs, '2026-12-25', { now: new Date('2026-12-27T02:15:00Z') });
    assert.deepEqual([day.covered, day.usd], [true, 144]);
    assert.ok(runs.length < 300, `pruned (${runs.length} rows)`);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('BRO-10090: the merge prunes by the retention rule, not by how much our last row had seen', () => {
  const at = (t) => new Date(t).toISOString();
  const start = Date.parse('2026-12-25T00:00:00Z');
  const remote = Array.from({ length: 300 }, (_, i) => ({ completedAt: at(start + i * 600000), runId: `r${i}`, costUsd: 1 }));
  for (const logKeepsSince of ['2026-12-27T12:00:00.000Z', '2026-12-26T00:00:00.000Z', undefined]) { // empty log, one-day writer, no stamp
    const ours = [{ completedAt: '2026-12-27T12:00:00.000Z', runId: 'ours', costUsd: 1, logKeepsSince }];
    assert.equal(mergeLlmScoringRuns(ours, remote, []).merged.length, 301, String(logKeepsSince));
  }
});
