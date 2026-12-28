import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { disqualifyingPath } = require('./api-fallback-disqualifier-core.js');
const registry = require('./reconcile-merged-json.js');
const m = require('./merge-state-files.js');
const { mergeDays } = require('./merge-daily-totals.js');
const { auditDisqualifiedPaths } = require('./unstage-api-fallback-disqualifiers.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const audit = 'data/audit/';

for (const file of [
  // card paths
  'outlet-ground-truth.json', 'exclusion-daily-totals.json', 'landings.jsonl',
  'pipeline-health/collect-review-texts.last-success', 'recover-ratings-state.json',
  'verify-all-scored-state.json', 'stage-latency.jsonl',
  // files that ride in the same commits
  'recover-ratings-report.json', 'exclusion-mirror-summary.json', 'orphan-unscored-some-show-2026.json',
  'score-public-since.json', 'mobile-detail-prune-candidates.json', 'rebuild-show-drift.json', 'tour-sweep.json',
  'pipeline-health/rebuild-reviews.last-success',
]) {
  test(`${file} no longer disqualifies the push fallback`, () => {
    assert.equal(disqualifyingPath([audit + file], registry), null);
  });
}

test('stage-latency still stays out of data commits (BRO-9632)', () => {
  const p = audit + 'stage-latency.jsonl';
  assert.deepEqual(auditDisqualifiedPaths([p, audit + 'landings.jsonl'], registry), [p]);
});

const lines = (...a) => a.map((x) => `${x}\n`).join('');

test('landings: union, never drops a remote row, even one missing from our copy', () => {
  const r = m.mergeAppendOnlyLog(lines('{"a":1}', '{"c":3}'), lines('{"a":1}', '{"b":2}'), lines('{"a":1}'));
  assert.equal(r.merged, lines('{"a":1}', '{"b":2}', '{"c":3}'));
  assert.equal(m.mergeAppendOnlyLog('', lines('x'), lines('x')).merged, lines('x'));
  assert.equal(m.mergeAppendOnlyLog(lines('y'), '', '').merged, lines('y'));
});

test('stage-latency: our rotation stays, their appends stay', () => {
  const r = m.mergeRotatingLog(lines('old2', 'mine'), lines('old1', 'old2', 'theirs'), lines('old1', 'old2'));
  assert.equal(r.merged, lines('old2', 'theirs', 'mine'));
  assert.equal(m.mergeRotatingLog('', lines('a'), lines('a')).merged, lines('a'));
  assert.equal(m.mergeRotatingLog(lines('b'), lines('a', 'b', 'a'), lines('a', 'b')).merged, lines('b', 'a'));
});

test('last-success: the newer date wins', () => {
  const a = 'Sat Dec 26 12:00:00 UTC 2026\n';
  const b = 'Sat Dec 26 13:00:00 UTC 2026\n';
  assert.equal(m.mergeStampText(a, b).merged, b);
  assert.equal(m.mergeStampText(b, a).merged, b);
  assert.equal(m.mergeStampText(a, '').merged, a);
});

test('recover state: both runs keep their stamps, our prune stays, theirs stays', () => {
  const base = { attempts: { gone: '1', theirsGone: '1', both: '1' } };
  const ours = { updatedAt: '3', attempts: { theirsGone: '1', both: '3', mine: '3' } };
  const remote = { updatedAt: '2', attempts: { gone: '1', both: '2', theirs: '2' } };
  assert.deepEqual(m.mergeRecoverRatingsState(ours, remote, base).merged, {
    updatedAt: '3', attempts: { both: '3', theirs: '2', mine: '3' },
  });
});

test('verify-all-scored state: cooldown never rolls back, an update beats a prune', () => {
  const show = (seen, alert) => ({ lastSeenAt: seen, lastAlertAt: alert });
  const base = { shows: { s: show('1', null), t: show('1', null), u: show('1', null) } };
  const ours = { version: 1, shows: { s: show('3', '1'), t: show('3', null) } };
  const remote = { version: 1, shows: { s: show('2', '2'), u: show('1', null) } };
  assert.deepEqual(m.mergeVerifyAllScoredState(ours, remote, base).merged.shows, {
    s: show('3', '2'), t: show('3', null),
  });
});

test('first-seen maps keep the earlier stamp', () => {
  assert.deepEqual(m.mergeScorePublicSince({ a: '2', b: '1' }, { a: '1', c: '3' }, {}).merged, { a: '1', c: '3', b: '1' });
  assert.deepEqual(m.mergeScorePublicSince({ a: '' }, { a: '1' }, {}).merged, { a: '1' });
});

test('daily totals: untouched days take theirs, our rewritten day wins, no day lost', () => {
  const d = (n) => ({ x: n });
  const base = { days: { '2026-12-01': d(1), '2026-12-02': d(1) } };
  const ours = { days: { '2026-12-01': d(1), '2026-12-02': d(5) } };
  const theirs = { days: { '2026-12-01': d(9), '2026-12-02': d(2), '2026-12-03': d(3) } };
  assert.deepEqual(mergeDays(ours, theirs, base).days, { '2026-12-01': d(9), '2026-12-02': d(5), '2026-12-03': d(3) });
});

// The real CLI the fallback runs, on each non-JSON-default shape.
test('push-via-git-api-merge keeps raw bytes for text files and one-day-per-line totals', (t) => {
  const dir = makeTmpDir(t, 'leftovers-');
  const run = (p, ours, remote, base) => {
    const files = [ours, remote, base].map((c, i) => {
      const f = path.join(dir, `${i}`);
      fs.writeFileSync(f, c);
      return f;
    });
    return execFileSync(process.execPath, [path.join(here, 'push-via-git-api-merge.js'), p, ...files], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  };
  assert.equal(run(audit + 'landings.jsonl', lines('{"z": 1}'), lines('{"y": 2}'), ''), lines('{"y": 2}', '{"z": 1}'));
  const day = (k) => `{\n  "days": {\n    "${k}": {}\n  }\n}\n`;
  assert.equal(run(audit + 'exclusion-daily-totals.json', day('2026-12-02'), day('2026-12-01'), ''),
    '{\n  "days": {\n    "2026-12-01": {},\n    "2026-12-02": {}\n  }\n}\n');
});

// End to end through push-via-git-api.sh: deleting a marker another run has just
// rewritten must keep theirs (the broadcast gate reads it).
test('fallback keeps a remotely rewritten orphan marker that we deleted', (t) => {
  const d = makeTmpDir(t, 'leftovers-git-');
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
  const remote = path.join(d, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  const clone = (n) => {
    const c = path.join(d, n);
    execFileSync('git', ['clone', '-q', remote, c], { stdio: 'ignore' });
    git(c, 'config', 'user.email', 't@t'); git(c, 'config', 'user.name', 't');
    return c;
  };
  const marker = audit + 'orphan-unscored-x.json';
  const commit = (c, msg) => { git(c, 'add', '-A'); git(c, 'commit', '-qm', msg); };
  const write = (c, p, v) => { fs.mkdirSync(path.dirname(path.join(c, p)), { recursive: true }); fs.writeFileSync(path.join(c, p), v); };
  const a = clone('a');
  write(a, marker, '{"detectedAt":"2026-01-01"}\n'); commit(a, 'base'); git(a, 'push', '-q', 'origin', 'HEAD:main');
  const b = clone('b');
  const base = git(b, 'rev-parse', 'HEAD');
  write(a, marker, '{"detectedAt":"2026-01-02"}\n'); commit(a, 'theirs'); git(a, 'push', '-q', 'origin', 'HEAD:main');
  fs.rmSync(path.join(b, marker)); write(b, 'other.txt', 'mine\n'); commit(b, 'ours');
  execFileSync('bash', [path.join(here, 'push-via-git-api.sh'), 'main', base], { cwd: b, stdio: 'ignore' });
  assert.equal(git(remote, 'show', `main:${marker}`), '{"detectedAt":"2026-01-02"}');
  assert.equal(git(remote, 'show', 'main:other.txt'), 'mine');
});
