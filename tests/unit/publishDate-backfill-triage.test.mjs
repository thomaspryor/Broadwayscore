// LIVE-DATA-LANE: reads data/audit/.publish-date-triage-VEV30x/files.json (read by the test); data/audit/.publish-date-triage-VEV30x (untracked core data); data/audit/.publish-date-triage-Xqa6H5 (untracked core data); +8 more. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { runPublishDateBackfillTriage, scopeCrossProductionIssues } = require('../../scripts/lib/publish-date-backfill-triage');

test('refreshes evidence, applies scoped triage, then runs the blocking contamination gate', () => {
  const calls = [];
  const repoRoot = process.cwd();
  let manifest;
  runPublishDateBackfillTriage({
    repoRoot,
    touchedFiles: ['oh-mary-2024/outlet--critic.json', 'children-of-a-lesser-god-1980/outlet--critic.json', 'oh-mary-2024/outlet--critic.json'],
    run(command, args, options) {
      calls.push([path.basename(args[0]), ...args.slice(1)]);
      assert.equal(command, process.execPath);
      assert.equal(options.cwd, repoRoot);
      assert.deepEqual(options.stdio, args[0].endsWith('audit-review-contamination.js') ? ['inherit', 'pipe', 'inherit'] : 'inherit');
      if (path.basename(args[0]) === 'auto-triage-cross-production.js') {
        manifest = args[2].slice('--files-from='.length);
        assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), [
          'children-of-a-lesser-god-1980/outlet--critic.json', 'oh-mary-2024/outlet--critic.json',
        ]);
      }
      return { status: 0 };
    },
  });
  assert.deepEqual(calls, [
    ['audit-cross-production.js'],
    ['auto-triage-cross-production.js', '--apply', `--files-from=${manifest}`],
    ['audit-review-contamination.js', '--gate'],
  ]);
  assert.equal(fs.existsSync(path.dirname(manifest)), false, 'temporary scope must be removed');
});

for (const failureIndex of [0, 1, 2]) {
  for (const failure of [{ status: 1 }, { status: null, signal: 'SIGTERM' }, { error: new Error('spawn failed') }]) {
    test(`fails closed at safety step ${failureIndex + 1}: ${failure.error?.message || failure.signal || failure.status}`, () => {
      let calls = 0;
      assert.throws(() => runPublishDateBackfillTriage({
        touchedFiles: new Set(['oh-mary-2024/outlet--critic.json']),
        run() { return calls++ === failureIndex ? failure : { status: 0 }; },
      }), /publishDate backfill safety check failed/);
      assert.equal(calls, failureIndex + 1, 'must stop before any later step or completion');
    });
  }
}

test('dry runs and batches with no dates written perform no triage writes or audits', () => {
  const run = () => assert.fail('unexpected subprocess');
  runPublishDateBackfillTriage({ touchedFiles: ['oh-mary-2024/outlet--critic.json'], dryRun: true, run });
  runPublishDateBackfillTriage({ touchedFiles: [], run });
});

test('scope includes newly dated files and leaves other reviews in the same show alone', () => {
  const issues = [
    { file: 'children-of-a-lesser-god-1980/outlet--critic.json', filedUnder: 'children-of-a-lesser-god-1980', closerTo: 'children-of-a-lesser-god-2018', matchReason: 'publish-date' },
    { file: 'children-of-a-lesser-god-1980/other--critic.json', filedUnder: 'children-of-a-lesser-god-1980', closerTo: 'children-of-a-lesser-god-2018', matchReason: 'publish-date' },
    { file: 'unrelated-show/outlet--critic.json', filedUnder: 'unrelated-show', closerTo: 'another-production', matchReason: 'publish-date' },
  ];
  assert.deepEqual(scopeCrossProductionIssues(issues, ['children-of-a-lesser-god-1980/outlet--critic.json']), [issues[0]]);
  assert.deepEqual(scopeCrossProductionIssues(issues, []), []);
  assert.equal(scopeCrossProductionIssues(issues, null), issues);
});

// BRO-7355: the gate reads every review, so a leak the batch did not make threw the whole day's dates away.
function batch(t, report) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'date-triage-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const repo = path.join(repoRoot, 'data', 'review-texts');
  const write = (f, d) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), JSON.stringify(d, null, 2)); };
  const read = (f) => JSON.parse(fs.readFileSync(path.join(repo, f), 'utf8'));
  const old = { showId: 's', url: 'https://paper.example/a', publishDate: '2026-10-06' };
  for (const f of ['s/a.json', 's/b.json', 'other/x.json']) write(f, old);
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  git('init', '-q'); git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
  for (const f of ['s/a.json', 's/b.json']) write(f, { ...old, publishDate: '2026-02-01', dateSource: 'archive', wrongAuthor: true });
  const go = () => runPublishDateBackfillTriage({
    repoRoot, touchedFiles: ['s/a.json', 's/b.json'],
    run(cmd, args, opts) {
      if (cmd === 'git') return spawnSync(cmd, args, opts);
      if (!args[0].endsWith('audit-review-contamination.js')) return { status: 0 };
      return { status: 1, stdout: report ? `x\nGATE-LEAKS: ${JSON.stringify(report)}\ny\n` : 'x\n' };
    },
  });
  return { go, read };
}

test('a leak the batch did not make keeps every date it read (Dec 30 2026)', (t) => {
  const { go, read } = batch(t, { leaks: ['other/x.json'], strictHits: 9, floor: 25 });
  go();
  assert.deepEqual(['s/a.json', 's/b.json', 'other/x.json'].map((f) => read(f).publishDate), ['2026-02-01', '2026-02-01', '2026-10-06']);
});

test('a leak the batch made is undone and not tried again tomorrow; the rest stay (Nov 3 to 10 2026)', (t) => {
  const { go, read } = batch(t, { leaks: ['s/a.json'], strictHits: 1, floor: 25 });
  go();
  assert.equal(read('s/a.json').publishDate, '2026-10-06');
  assert.ok(read('s/a.json').dateRecheckAttempted);
  assert.equal(read('s/a.json').dateSource, undefined);
  assert.equal(read('s/a.json').wrongAuthor, true, 'what else this run learned stays');
  assert.equal(read('s/b.json').publishDate, '2026-02-01');
});

test('a mass spike, or a gate that gives no reason, still fails the batch', (t) => {
  for (const report of [{ leaks: ['s/a.json'], strictHits: 26, floor: 25 }, { leaks: [], strictHits: 26, floor: 25 }, null]) assert.throws(batch(t, report).go, /safety check failed/);
});
