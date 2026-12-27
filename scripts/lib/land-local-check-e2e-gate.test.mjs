import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('local defaults include and arm the e2e unit gate regardless of the shell setting', () => {
  for (const setting of [undefined, '', '0', '1']) {
    const env = { ...process.env };
    if (setting === undefined) delete env.LAND_E2E_UNIT_BLOCKING;
    else env.LAND_E2E_UNIT_BLOCKING = setting;
    const probe = spawnSync(process.execPath, ['-e', `
      const check = require('./scripts/lib/land-local-check.js');
      const gates = check.parseArgs([]).gates;
      if (!gates.includes('unit-tests-e2e')) throw new Error('e2e unit gate missing from defaults');
      const env = check.localGateEnv(process.env);
      process.env.LAND_E2E_UNIT_BLOCKING = env.LAND_E2E_UNIT_BLOCKING;
      const delta = require('./scripts/lib/land-gate-delta.js');
      const [result] = delta.decideAllGates({ gates: ['unit-tests-e2e'], base: 'base', branch: 'branch',
        read: dir => dir === 'branch' ? { exit: 1, text: 'failure' } : { exit: 0, text: '' } });
      console.log(JSON.stringify({ included: gates.includes('unit-tests-e2e'), verdict: result.verdict }));
    `], { cwd: process.cwd(), env, encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout), { included: true, verdict: 'fail' }, `setting ${setting}`);
  }
});
