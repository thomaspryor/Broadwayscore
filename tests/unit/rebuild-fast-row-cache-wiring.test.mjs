/**
 * BRO-8503 stage 2: rebuild-fast.yml wires the per-show row cache.
 * Pins the parts a later edit could silently drop: the job-level mode (so the
 * commit step's redo uses it too), dispatch-only restore, cron-only save with a
 * per-run key, and the prune that keeps the actions-cache budget (BRO-3887).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const wf = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/rebuild-fast.yml'), 'utf8'));
const job = wf.jobs['rebuild-fast'];
const step = (name) => job.steps.find(s => s.name === name);
const idx = (name) => job.steps.findIndex(s => s.name === name);

test('row cache mode is set at job level: on for dispatch, write for cron', () => {
  assert.equal(job.env.REBUILD_ROW_CACHE, "${{ github.event_name == 'workflow_dispatch' && 'on' || 'write' }}");
  for (const s of job.steps) assert.ok(!(s.env && 'REBUILD_ROW_CACHE' in s.env), `${s.name} overrides the job-level mode`);
});

test('dispatch restores before the rebuild; every successful run on main saves, after it', () => {
  const restore = step('Restore row cache');
  assert.match(restore.if, /github\.event_name == 'workflow_dispatch'/);
  assert.equal(restore.with.path, '.cache/rebuild-row-cache.json');
  assert.match(restore.with['restore-keys'], /^rebuild-row-cache-v1-\s*$/);
  // Never a saved key's prefix (codex review): the newest entry must win, not an old one for a reused sha.
  assert.equal(restore.with.key, 'rebuild-row-cache-v1-newest');
  assert.ok(idx('Restore row cache') < idx('Rebuild reviews.json'));
  const key = step('Row cache key');
  assert.match(key.if, /steps\.rebuild\.outcome == 'success'/);
  // Cron only, and only with a cache file: checked in the script so the if: stays fail-closed (BRO-3127).
  assert.match(key.run, /"\$RUN_REF" = "refs\/heads\/main"/);
  assert.equal(key.env.RUN_REF, '${{ github.ref }}');
  assert.match(key.run, /-s \.cache\/rebuild-row-cache\.json/);
  assert.match(key.run, /date -u \+%Y%m%d%H%M%S/, 'per-run key: every save is its own entry, so a quiet day still refreshes the cache');
  assert.match(key.run, /save=true/);
  assert.doesNotMatch(JSON.stringify(job.steps), /rebuild-row-cache-v1-[^"]*run_id/);
  const save = step('Save row cache');
  assert.equal(save['continue-on-error'], true);
  assert.equal(save.if, "always() && steps.rebuild.outcome == 'success' && steps.row_cache_key.outputs.save == 'true'");
  assert.equal(save.with.path, '.cache/rebuild-row-cache.json');
  assert.ok(idx('Rebuild reviews.json') < idx('Save row cache'));
});

test('a successful save is pruned to the newest 2 with a token', () => {
  const prune = step('Prune row cache');
  assert.equal(prune.if, "always() && steps.rebuild.outcome == 'success' && steps.row_cache_key.outputs.save == 'true'");
  assert.equal(prune['continue-on-error'], true);
  assert.equal(prune.env.GH_TOKEN, '${{ github.token }}');
  assert.match(prune.run, /prune-github-actions-cache\.js "rebuild-row-cache-v1-" --ref="\$RUN_REF" --keep=2/);
  assert.equal(prune.env.RUN_REF, '${{ github.ref }}');
  assert.equal(step('Save row cache').id, 'save_row_cache');
  assert.equal(wf.permissions.actions, 'write');
});

// BRO-8503 regression: the save was cron-only, cron runs come about once a day
// while dispatch runs come every few minutes, so the cache never warmed. No
// event or schedule check may come back on the key, save or prune steps.
test('the row cache saves on every successful run on main, never gated to one event', () => {
  for (const name of ['Row cache key', 'Save row cache', 'Prune row cache']) {
    const s = step(name);
    const text = JSON.stringify({ if: s.if, env: s.env, run: s.run, with: s.with });
    assert.doesNotMatch(text, /event_name|EVENT_NAME|schedule|workflow_dispatch/, `${name} must not depend on the triggering event`);
  }
});
