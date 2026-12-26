// BRO-8028: the deploy-frequency step in check-cron-health.yml must stay advisory and time-boxed
// so it can never skip or starve the critical-cron checks that follow it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const target = process.argv[2] || new URL('../.github/workflows/check-cron-health.yml', import.meta.url);
const y = fs.readFileSync(target, 'utf8');
test('deploy frequency step in check-cron-health.yml is advisory and time-boxed, before the cron checks', () => {
  const i = y.indexOf('- name: Production deploy frequency');
  const j = y.indexOf('- name: Check critical crons ran recently');
  assert.ok(i > 0 && j > i);
  const block = y.slice(i, j);
  assert.match(block, /timeout-minutes: 2/);
  assert.match(block, /continue-on-error: true/);
});

// BRO-8812: duration is the deploy JOB's time, never run wall time (queue wait inflated it 62 vs 13 min).
test('deploy duration step measures the deploy job and never run createdAt/updatedAt', () => {
  const i = y.indexOf('- name: Check deploy duration regression');
  assert.ok(i > 0);
  const rest = y.slice(i + 10);
  const next = rest.search(/\n      - name: /);
  const block = next < 0 ? rest : rest.slice(0, next);
  const code = block.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.match(code, /DURATION_MINS=\$\(gh_run_deploy_minutes/);
  assert.doesNotMatch(code, /created_?at|updated_?at/i);
  assert.match(code, /\[ "\$RC" -ne 0 \] && continue/);
  assert.match(code, /API_ERRORS/);
  assert.match(block, /MEASURED" -lt 3/);
});
