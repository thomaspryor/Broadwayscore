/**
 * BRO-9270: the poller's fast_path inline rebuild timed out at its 15-min step
 * cap (runs 49081417115, 49089444619) because it ran every show cold. It must
 * restore rebuild-fast's row cache before the rebuild and run with
 * REBUILD_ROW_CACHE=on, saving only after a cold rebuild (BRO-9291).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const wf = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/opening-night-poller.yml'), 'utf8'));
const steps = wf.jobs.poll.steps;
const idx = (n) => steps.findIndex((s) => s.name === n);

test('fast_path rebuild runs with the row cache on, restored first', () => {
  const rebuild = steps[idx('Rebuild reviews.json (fast_path)')];
  assert.equal(rebuild.env.REBUILD_ROW_CACHE, 'on');
  const restore = steps[idx('Restore row cache')];
  assert.ok(restore, 'Restore row cache step missing');
  assert.equal(restore.with.path, '.cache/rebuild-row-cache.json');
  assert.equal(restore.with.key, 'rebuild-row-cache-v1-newest');
  assert.match(restore.with['restore-keys'], /^rebuild-row-cache-v1-\s*$/);
  assert.ok(idx('Restore row cache') < idx('Rebuild reviews.json (fast_path)'));
});

test('poller saves the row cache only through the cold-run decision (BRO-9291)', () => {
  const decide = steps[idx('Row cache save decision')];
  assert.ok(decide, 'decision step missing');
  assert.match(decide.run, /row-cache-save-decision\.js decide/);
  assert.match(decide.env.BORN_BEFORE, /row_cache_before\.outputs\.born/);
  assert.ok(idx('Row cache restored bornAt') > idx('Restore row cache') && idx('Row cache restored bornAt') < idx('Rebuild reviews.json (fast_path)'), 'bornAt snapshot must sit between restore and rebuild');
  assert.ok(idx('Row cache save decision') > idx('Rebuild reviews.json (fast_path)'));
  const saves = steps.filter((s) => /actions\/cache\/save/.test(s.uses || '') && /rebuild-row-cache/.test(String(s.with?.path)));
  assert.equal(saves.length, 1);
  assert.match(saves[0].if, /row_cache_decide\.outputs\.save == 'true'/);
  assert.match(saves[0].with.key, /^rebuild-row-cache-v1-poller-.*github\.run_id/);
  const prune = steps[idx('Prune row cache')];
  assert.match(prune.run, /prune-github-actions-cache\.js "rebuild-row-cache-v1-".*--keep=2/);
});

test('fast_path rebuild step timeout survives a cold (row-cache miss) rebuild', () => {
  const rebuild = steps[idx('Rebuild reviews.json (fast_path)')];
  assert.ok(rebuild['timeout-minutes'] >= 25, 'cold rebuild takes 14-15 min on CI; 15 timed out twice');
});
