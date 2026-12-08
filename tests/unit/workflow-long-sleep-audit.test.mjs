// BRO-8908 class guard: a hosted-runner job must not park in a long `sleep`. The 50 minute `deferred-retry` sleep and the
// per-show sleeping jobs held 20+ of the ~40 slots at once on 2026-12-07. The audit is advisory repo-wide (CLAUDE.md
// rule 19: it prints, exit 0, until --strict is armed), but vercel-deploy.yml is pinned clean here: restoring the old
// `sleep "$RETRY_AFTER"` job turns this red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { findLongSleeps } = require('../../scripts/lib/workflow-long-sleep.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('flags the exact BRO-8028 sleeper, a long literal, and the probe pattern', () => {
  const old = `      run: |
          case "$RETRY_AFTER" in ''|*[!0-9]*) RETRY_AFTER=1800 ;; esac
          [ "$RETRY_AFTER" -gt 3000 ] && RETRY_AFTER=3000
          sleep "$RETRY_AFTER"
          gh workflow run vercel-deploy.yml -f source=deferred`;
  assert.deepEqual(findLongSleeps(old).map((f) => [f.kind, f.line]), [['variable', 4]]);
  assert.deepEqual(findLongSleeps('  run: sleep 3000').map((f) => f.kind), ['literal']);
  assert.equal(findLongSleeps('          if [ "$WAIT" -gt 0 ]; then sleep "$WAIT"; fi').length, 1);
  assert.equal(findLongSleeps('            sleep $((SLEEP_MIN * 60))').length, 1);
});

test('does not flag short backoff, the 600s self-cancel guard, comments, or a reasoned exemption', () => {
  assert.deepEqual(findLongSleeps('            sleep $((i * 3 + RANDOM % 5))\n  sleep 600\n  sleep 30\n  sleep $DELAY\n# sleep 5000'), []);
  const exempt = '# hygiene-long-sleep-ok: clock job, wakes once per show\n  sleep "$RETRY_AFTER"';
  assert.deepEqual(findLongSleeps(exempt), []);
  assert.equal(findLongSleeps('# hygiene-long-sleep-ok:\n  sleep "$RETRY_AFTER"').length, 1, 'a marker with no reason does not exempt');
});

test('vercel-deploy.yml holds no long sleep and no sleeper retry job', () => {
  const y = fs.readFileSync(path.join(ROOT, '.github/workflows/vercel-deploy.yml'), 'utf8');
  assert.deepEqual(findLongSleeps(y), []);
  assert.doesNotMatch(y, /^ {2}deferred-retry:/m);
});

test('unit-suffixed sleeps are measured too (sleep 15m, sleep 1h flagged; sleep 5m, sleep 30s not)', async () => {
  const { findLongSleeps } = await import('../../scripts/lib/workflow-long-sleep.js');
  const wf = (a) => `    steps:\n      - run: sleep ${a}\n`;
  assert.equal(findLongSleeps(wf('15m')).length, 1);
  assert.equal(findLongSleeps(wf('1h')).length, 1);
  assert.equal(findLongSleeps(wf('5m')).length, 0);
  assert.equal(findLongSleeps(wf('30s')).length, 0);
});

test('a quoted literal sleep is parsed, not skipped (ship-check BRO-8908)', () => {
  assert.equal(findLongSleeps('  sleep "3000"').length, 1);
  assert.equal(findLongSleeps("  sleep '15m'").length, 1);
  assert.equal(findLongSleeps('  sleep "30"').length, 0);
});
