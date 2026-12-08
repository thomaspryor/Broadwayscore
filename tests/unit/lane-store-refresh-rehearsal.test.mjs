// LIVE-DATA-LANE: the rehearsal reads data/shows.json and data/critic-registry.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101), like opening-night-lane-rehearsal.test.mjs.
// BRO-8909 goal 3: the rehearsal drives the real store-refresh port against a fake store on the virtual clock.
// Requires the real rehearsal (CLAUDE.md section 15); the fixture is synthetic (no review text from the private repo).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rehearsal = require('../../scripts/lib/opening-night-lane/rehearsal.js');
const { buildSyntheticFixture } = require('../../scripts/lib/opening-night-lane/rehearsal-fixture.js');

const run = (storeRefresh, latency) => rehearsal.runRehearsal({ fixture: buildSyntheticFixture(), storeRefresh, latency });

test('off: the lane never asks the store, and the deploy rehearsal still passes', async () => {
  const o = await run('off');
  assert.equal(o.pass, true);
  assert.equal(o.checks.store.dispatches, 0);
  assert.deepEqual(o.checks.store.problems, []);
});

test('shadow: the lane asks for a dry run of this show only and nothing is written', async () => {
  const o = await run('shadow');
  assert.equal(o.pass, true, JSON.stringify(o.checks.store));
  assert.ok(o.checks.store.dispatches > 0);
  assert.equal(o.checks.store.writes, 0);
  assert.equal(o.checks.store.storeLive, 0);
});

test('on: every live review is served by the store before the deploy, inside the bar', async () => {
  const o = await run('on');
  assert.equal(o.pass, true, JSON.stringify(o.checks.store));
  const s = o.checks.store;
  assert.ok(s.writes > 0);
  assert.equal(s.storeLive, s.live);
  assert.ok(s.foundToStoreMedianMs < s.foundToDeployMedianMs, `store ${s.foundToStoreMedianMs} vs deploy ${s.foundToDeployMedianMs}`);
});

test('on: a store slower than the bar fails the rehearsal (storeSlow)', async () => {
  const o = await run('on', { storeMs: rehearsal.STORE_BAR_MS + 60 * 1000 });
  assert.equal(o.checks.store.pass, false);
  assert.ok(o.checks.store.storeSlow.length > 0);
  assert.equal(o.pass, false);
});

// The publisher stops watching the store once the deploy is verified live, so a store that loses to the deploy reads as
// never-store-live (or store-after-deploy when both land in one poll). Either way the night is not credited to the store.
test('on: a store slower than the deploy fails the rehearsal', async () => {
  const d = rehearsal.DEFAULT_LATENCY;
  const o = await run('on', { storeMs: d.deployMs + d.cdnMs + 2 * 60 * 1000 });
  assert.equal(o.checks.store.pass, false);
  assert.equal(o.pass, false);
  assert.ok(o.checks.store.problems.some((p) => /^(store-after-deploy|never-store-live):/.test(p)), JSON.stringify(o.checks.store.problems));
});

test('CLI: a store rehearsal refuses to write the health or arm record', async () => {
  const { spawnSync } = await import('node:child_process');
  const cli = new URL('../../scripts/opening-night-lane-rehearse.js', import.meta.url).pathname;
  for (const extra of [[], ['--out', 'data/audit/lane-rehearsal.json'], ['--out', 'data/audit/lane-rehearsal-recorded.json']]) {
    const r = spawnSync(process.execPath, [cli, '--rehearse', '--store-refresh', 'on', ...extra], { encoding: 'utf8' });
    assert.equal(r.status, 2, `${extra.join(' ')}: ${r.stderr}`);
  }
  const bad = spawnSync(process.execPath, [cli, '--rehearse', '--store-refresh', 'maybe', '--out', '/dev/null'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
});
