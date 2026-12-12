import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { deployJobMinutes } = createRequire(import.meta.url)('./deploy-job-minutes.js');

const job = (o = {}) => ({ name: 'deploy', conclusion: 'success', started_at: '2026-12-08T22:45:22Z', completed_at: '2026-12-08T22:58:29Z', ...o });

test('measures the deploy job, not the run (13 min from run 48170656674)', () => {
  assert.equal(deployJobMinutes([{ name: 'should-deploy', conclusion: 'success', started_at: '2026-12-08T22:00:00Z', completed_at: '2026-12-08T22:01:00Z' }, job()]), 13);
});
test('returns null for skipped, failed, missing or malformed deploy jobs', () => {
  assert.equal(deployJobMinutes([job({ conclusion: 'skipped', started_at: null, completed_at: null })]), null);
  assert.equal(deployJobMinutes([job({ conclusion: 'failure' })]), null);
  assert.equal(deployJobMinutes([{ name: 'check-streak', conclusion: 'success' }]), null);
  assert.equal(deployJobMinutes([job({ completed_at: 'garbage' })]), null);
  assert.equal(deployJobMinutes([job({ completed_at: '2026-12-08T22:00:00Z' })]), null);
  assert.equal(deployJobMinutes(null), null);
});

test('CLI exits 3 for an unmeasurable run, 0 with minutes for a measurable one', async () => {
  const { spawnSync } = await import('node:child_process');
  const cli = new URL('./deploy-job-minutes.js', import.meta.url).pathname;
  const a = spawnSync('node', [cli], { input: JSON.stringify([job({ conclusion: 'skipped' })]) });
  assert.equal(a.status, 3);
  const b = spawnSync('node', [cli], { input: JSON.stringify([job()]) });
  assert.equal(b.status, 0);
  assert.equal(b.stdout.toString().trim(), '13');
});
