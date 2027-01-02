// BRO-10495: a Land job that queued for the landing mutex was refused its one retry after main moved, because the
// queue time was charged against the retry window. Runs land.yml's real "Land the branch" script with node stubbed
// and hands its deadline to the real deadlineRefusal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { deadlineRefusal } = require('../../scripts/lib/land-branch.js');
const { STALE_AGE_MS, DEADLINE_MINUTES } = require('../../scripts/lib/land-mutex.js');
const { LAND_JOB_TIMEOUT_MINUTES } = require('../../scripts/lib/land-retry-on-cancel.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const lines = readFileSync(path.join(ROOT, '.github/workflows/land.yml'), 'utf8').split('\n');

function runBlock(stepName) {
  const i = lines.findIndex((l) => l === `      - name: ${stepName}`);
  assert.ok(i >= 0, `step ${stepName} exists`);
  const r = lines.findIndex((l, k) => k > i && /^ {8}run: \|$/.test(l));
  const out = [];
  for (let k = r + 1; k < lines.length && (lines[k] === '' || /^ {10}/.test(lines[k])); k += 1) out.push(lines[k].slice(10));
  return out.join('\n');
}

function runLand({ nodeExit, startedMinAgo = 0, startedAt, pushed = null, onMain = false, env = {} }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'deadman-'));
  try {
    const log = path.join(dir, 'calls.log');
    const stub = (name, body) => { writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`); chmodSync(path.join(dir, name), 0o755); };
    const marker = path.join(dir, 'pushed-sha');
    // node stands in for land.js: it writes the push marker (as landBranch does) when the case has a push.
    stub('node', `echo "node deadline=$LAND_DEADLINE_MIN marker=$LAND_PUSH_MARKER $*" >> "${log}"; ${pushed ? `echo ${pushed} > "$LAND_PUSH_MARKER";` : ''} exit ${nodeExit}`);
    stub('git', `echo "git $*" >> "${log}"; case "$1" in merge-base) exit ${onMain ? 0 : 1};; esac; exit 0`);
    stub('pkill', `echo "pkill $*" >> "${log}"; exit 0`);
    // The step script hardcodes /tmp/land-result.json; point it at this dir.
    const script = runBlock('Land the branch').replaceAll('/tmp/land-result.json', path.join(dir, 'result.json')).replaceAll('/tmp/land.log', path.join(dir, 'land.log')).replaceAll('/tmp/land-riders.json', path.join(dir, 'riders.json')).replaceAll('/tmp/land-pushed-sha', marker);
    writeFileSync(path.join(dir, 'run.sh'), `set -eo pipefail\n${script}\n`);
    const out = path.join(dir, 'out');
    const stdout = execFileSync('bash', [path.join(dir, 'run.sh')], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, BRANCH: 'land/x', TIP: 'a'.repeat(40), BASE: 'b'.repeat(40), GITHUB_OUTPUT: out, LAND_JOB_STARTED_AT: startedAt ?? String(Math.floor(Date.now() / 1000) - startedMinAgo * 60), ...env },
    });
    return { stdout, output: existsSync(out) ? readFileSync(out, 'utf8') : '', calls: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a run that waited for the mutex still gets one retry after main moves', () => {
  // The seen case: ~50 min queued plus setup, then a 37 min first attempt.
  const r = runLand({ nodeExit: 124, startedMinAgo: 60 });
  const deadlineMin = Number(/node deadline=(\d+)/.exec(r.calls)[1]);
  assert.equal(deadlineRefusal({ attempt: 2, elapsedMs: 37 * 60000, deadlineMs: deadlineMin * 60000 }), null);
});

test('the step budget fits inside the job timeout, and a queue ticket outlives the longest wait plus hold', () => {
  const budget = Number(/deadman: (\d+) min backstop/.exec(runLand({ nodeExit: 124, env: { LAND_HOLD_CAP_MIN: '0' } }).stdout)[1]);
  const hold = Number(/deadman: (\d+) min backstop/.exec(runLand({ nodeExit: 124 }).stdout)[1]);
  assert.ok(budget <= LAND_JOB_TIMEOUT_MINUTES - 10, `${budget} min budget inside a ${LAND_JOB_TIMEOUT_MINUTES} min job`);
  assert.ok(STALE_AGE_MS > (DEADLINE_MINUTES + hold) * 60000, 'a live waiter or holder is never judged stale');
});
