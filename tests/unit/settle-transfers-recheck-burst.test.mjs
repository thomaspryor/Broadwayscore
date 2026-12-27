// BRO-9745: a dispatched recheck burst clears a backlog of wrong title-only tryout links in one run.
// Runs the REAL step script from update-show-status.yml (CLAUDE.md rule 15) with a stubbed `node`,
// so it pins: schedule (empty input) stays at 2, a burst gets the bigger budget and is capped at 30,
// junk input falls back to 2, and the job timeout funds the burst's larger step cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');

const wf = yaml.load(readFileSync(new URL('../../.github/workflows/update-show-status.yml', import.meta.url), 'utf8'));
const job = wf.jobs['update-shows'];
const step = job.steps.find((s) => s.name === 'Settle transfer links (model vote)');

const runWith = (t, input) => {
  const bin = makeTmpDir(t, 'burst-');
  writeFileSync(join(bin, 'node'), '#!/bin/sh\necho "ARGS $*"\n');
  chmodSync(join(bin, 'node'), 0o755);
  return execFileSync('bash', ['-e', '-c', step.run], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, RECHECK_LIMIT_INPUT: input } });
};
const args = (out) => out.split('\n').find((l) => l.startsWith('ARGS ')) || '';

test('schedule and default runs recheck 2 with the small budget', (t) => {
  for (const v of ['', '2']) assert.match(args(runWith(t, v)), /--recheck-limit=2 --max-usd=0.4 --time-budget-min=6/);
});
test('a burst gets the larger budget and is capped at 30', (t) => {
  assert.match(args(runWith(t, '20')), /--recheck-limit=20 --max-usd=1.5 --time-budget-min=15/);
  assert.match(args(runWith(t, '99')), /--recheck-limit=30 /);
});
test('junk input falls back to 2 with a warning', (t) => {
  const out = runWith(t, 'abc');
  assert.match(args(out), /--recheck-limit=2 /);
  assert.match(out, /::warning::/);
});
test('the job timeout funds the burst step cap (20 min) with the workflow\'s 15% headroom', () => {
  assert.match(String(step['timeout-minutes']), /&& 20 \|\| 8/);
  assert.ok(job['timeout-minutes'] >= 157 + 12, `job timeout ${job['timeout-minutes']} too small for the burst`);
});
