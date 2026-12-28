// BRO-10050: runs gather-reviews.yml's real merge step on a cache too big for one command line.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const { serpMergeLag } = require('../../scripts/lib/actions-cache-budget.js');

const wf = yaml.load(fs.readFileSync(new URL('../../.github/workflows/gather-reviews.yml', import.meta.url), 'utf8'));
const step = wf.jobs['merge-serp-cache'].steps.find((s) => /^Merge shards/.test(s.name || ''));

const HOUR = 3600e3;
function put(dir, name, body, ageHours) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, body);
  const t = new Date(Date.now() - ageHours * HOUR);
  fs.utimesSync(f, t, t);
}

test('the merge step carries a 30,000-file cache, keeps the newest copy and drops day-old entries', { skip: process.platform !== 'linux' && 'runs the Linux runner step' }, (t) => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'serp-merge-'));
  t.after(() => fs.rmSync(box, { recursive: true, force: true }));
  const cache = path.join(box, 'bd-serp-cache');
  fs.mkdirSync(cache);
  put(cache, 'base-newer', 'keep', 1);
  put(cache, 'base-older', 'stale', 9);

  const shard = (n, fill) => {
    const src = path.join(box, `src${n}`, 'bd-serp-cache');
    fs.mkdirSync(src, { recursive: true });
    fill(src);
    const out = path.join(box, 'serp-shards', `shard-${n}`);
    fs.mkdirSync(out, { recursive: true });
    execFileSync('tar', ['-C', path.dirname(src), '-cf', path.join(out, 'serp-cache.tar'), 'bd-serp-cache']);
  };
  // 30,000 names of 220 characters: over the 6 MB ceiling Linux allows any one command line.
  const COUNT = 30000;
  shard(0, (d) => {
    for (let i = 0; i < COUNT; i++) fs.writeFileSync(path.join(d, String(i).padStart(220, '0')), '{}');
    put(d, 'base-newer', 'lose', 5);
    put(d, 'base-older', 'fresh', 2);
    put(d, 'both-shards', 'from-0', 2);
    put(d, 'expired', 'old', 30);
  });
  shard(1, (d) => put(d, 'both-shards', 'from-1', 6));

  const script = step.run.replaceAll('/tmp/', `${box}/`);
  assert.notEqual(script, step.run, 'the step no longer uses /tmp paths; update this test');
  const r = spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', env: { ...process.env, TMPDIR: box } });
  assert.equal(r.status, 0, r.stderr);
  const read = (f) => fs.readFileSync(path.join(cache, f), 'utf8');
  assert.equal(fs.readdirSync(cache).length, COUNT + 3);
  assert.equal(read('base-newer'), 'keep');
  assert.equal(read('base-older'), 'fresh');
  assert.equal(read('both-shards'), 'from-0');
  assert.match(r.stdout, /Merged 2 shard cache\(s\); dropped 1 expired/);
});

test('serpMergeLag flags a shard that waited over 3 hours for its merge, and nothing else', () => {
  const at = (key, iso) => ({ key, created_at: iso });
  const now = Date.parse('2026-12-27T07:00:00Z');
  const merged = at('bd-serp-cache-10-merged-1', '2026-12-26T20:57:00Z');
  const shard = (iso) => at('bd-serp-cache-12-gather-0', iso);
  // Broken since last night, with gathers still arriving.
  assert.match(serpMergeLag([shard('2026-12-27T06:34:00Z'), shard('2026-12-26T21:30:00Z'), merged], now), /21:30.*20:57/);
  assert.match(serpMergeLag([shard('2026-12-27T01:00:00Z')], now), /last merge: none/);
  // Quiet night, then a healthy run whose merge is still to come.
  assert.equal(serpMergeLag([shard('2026-12-27T06:20:00Z'), merged], now), null);
  assert.equal(serpMergeLag([merged, shard('2026-12-26T20:30:00Z')], now), null);
  assert.equal(serpMergeLag([], now), null);
  assert.match(serpMergeLag(undefined, now), /could not be checked/);
});
