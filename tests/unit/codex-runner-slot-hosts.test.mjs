// BRO-10483: the two gha Codex slots run on separate machines and can never both take slot 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/codex-runner.js');
const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
const now = Date.parse('2027-01-02T00:00:00Z');
const auth = (expMs) => JSON.stringify({ tokens: { access_token: `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000) })).toString('base64url')}.sig` } });
const plan = (offset, expMs) => R.laneForLogin({ lane: 'gha', slots: 1, offset, authText: auth(expMs), nowMs: now, runMs: 290 * 60_000 });

test('the workflow runs one gha slot per job', () => {
  const wf = read('.github/workflows/codex-runner.yml');
  assert.match(wf, /matrix:\n\s+host: \[0, 1\]/);
  assert.match(wf, /--lane gha --slots 1 --slot-offset "\$HOST"/);
  assert.match(wf, /name: codex-check-usage-\$\{\{ matrix\.host \}\}/);
  assert.match(read('scripts/codex/daily-runner.js'), /offset: OPTS\.slotOffset/);
});

test('a split host keeps one landing in flight, a wide pick list, and never borrows slot 0', () => {
  const src = read('scripts/codex/daily-runner.js');
  assert.match(src, /MAX_IN_FLIGHT = RUN_DIR \|\| SPLIT_HOST \? 1 : 2/);
  assert.match(src, /pickList: SPLIT_HOST \? 2 \* \(OPTS\.limit \+ 5\)/);
  assert.match(src, /slots: OPTS\.slotOffset > 0 \? 0 : 1, why: 'the Codex login did not restore'/);
  assert.match(read('.github/workflows/codex-runner.yml'), /usage\/codex-check-usage\.jsonl "\$RUNNER_TEMP"\/usage\/\*\//);
});

test('with a fresh login the two jobs take slots 3 and 4', () => {
  const later = now + 7 * 24 * 3600_000;
  assert.deepEqual([plan(0, later).base, plan(1, later).base], [3, 4]);
  assert.deepEqual([plan(0, later).slots, plan(1, later).slots], [1, 1]);
});

test('with a login that may refresh only the first job runs, on slot 0', () => {
  const soon = now + 60 * 60_000;
  assert.deepEqual([plan(0, soon).base, plan(0, soon).slots], [0, 1]);
  assert.equal(plan(1, soon).slots, 0);
});
