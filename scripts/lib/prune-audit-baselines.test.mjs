import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planPrune } = require('../prune-audit-baselines.js');

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-baselines-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}
const full = {
  'data/shows.json': '{}',
  'data/show-score-urls.json': '{}',
  'data/review-texts/show-a/x--y.json': '{}',
  'data/review-texts/show-b/x--y.json': '{}',
  'data/audit/aggregator-archive-integrity-baseline.json': JSON.stringify({ knownBad: ['dtli/show-a'] }),
  'data/aggregator-archive/dtli/show-a.html': '<html>',
};
const skipped = (root, opts) => planPrune(root, { minShowDirs: 2, ...opts }).filter((r) => r.skip).map((r) => r.script);

test('complete inputs: every data-driven baseline is pruned', () => {
  assert.deepEqual(skipped(fixture(full), { runnerTemp: undefined }), []);
});

test('a partial review corpus skips the corpus audits, so hits are not pruned as stale', () => {
  assert.deepEqual(skipped(fixture(full), { minShowDirs: 3 }),
    ['audit-cv-flag-contradiction.js', 'audit-duplicate-shows.js', 'audit-sibling-title-misroute.js']);
});

test('a missing archive source that the baseline names skips the archive audit', () => {
  const { ['data/aggregator-archive/dtli/show-a.html']: _, ...rest } = full;
  assert.deepEqual(skipped(fixture(rest)), ['audit-aggregator-archive-integrity.js']);
});

test('refused core data prunes nothing', () => {
  const root = fixture({ ...full, 'tmp/.skip-push-core-data': '' });
  assert.equal(skipped(root, { runnerTemp: path.join(root, 'tmp') }).length, 5);
});

test('check-corpus-drift.yml runs the prune before the live-data assertions', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/check-corpus-drift.yml', import.meta.url), 'utf8');
  const prune = yml.indexOf('node scripts/prune-audit-baselines.js');
  assert.ok(prune > yml.indexOf('node scripts/heal-sibling-misroutes.js --apply'));
  assert.ok(prune < yml.indexOf('name: Live-data assertions'));
});
