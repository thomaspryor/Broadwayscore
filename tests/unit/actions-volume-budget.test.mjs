// BRO-8913: run-volume audit rules + the budget guard for new workflows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseRunsBudget, summarizeRuns, overBudget, missingBudget, perDay } = require('../../scripts/lib/actions-volume.js');

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const WF_DIR = path.join(ROOT, '.github', 'workflows');

test('parseRunsBudget reads budget, exemption, or neither', () => {
  assert.deepEqual(parseRunsBudget('name: X\n# runs-budget: 24/day\non:'), { budget: 24, exempt: null });
  assert.deepEqual(parseRunsBudget('# runs-budget-ok: manual only\n'), { budget: null, exempt: 'manual only' });
  assert.deepEqual(parseRunsBudget('name: X\non: push\n'), { budget: null, exempt: null });
});

test('report rows are labelled by workflow file, never by the first run title', () => {
  // BRO-8913: a row named after one run title ("... much-ado-about-nothing") read as a
  // 1000-run loop for one show when it was every run of llm-ensemble-score.yml.
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'audit-actions-volume.js'), 'utf8');
  assert.ok(src.includes('${s.key}  ${JSON.stringify(s.byEvent)}'));
  assert.ok(!src.includes('${s.name}  ${JSON.stringify(s.byEvent)}'));
});

test('summarizeRuns keys by file name, strips @ref, counts no-ops by event', () => {
  const runs = [
    { path: '.github/workflows/a.yml', event: 'push', conclusion: 'success', run_started_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:02:00Z' },
    { path: '.github/workflows/a.yml@refs/heads/main', event: 'workflow_dispatch', conclusion: 'cancelled' },
    { path: '.github/workflows/a.yml', event: 'schedule', conclusion: 'skipped' },
    { path: '.github/workflows/b.yml', event: 'schedule', conclusion: 'failure' },
  ];
  const s = summarizeRuns(runs);
  assert.equal(s.size, 2);
  const a = s.get('a.yml');
  assert.equal(a.total, 3);
  assert.equal(a.noop, 2);
  assert.equal(a.runnerMinutes, 2);
  assert.deepEqual(a.byEvent, { push: 1, workflow_dispatch: 1, schedule: 1 });
  assert.equal(s.get('b.yml').failed, 1);
});

test('overBudget flags only files at 2x budget or more, scaled to a day', () => {
  const s = summarizeRuns(Array.from({ length: 30 }, () => ({ path: '.github/workflows/a.yml', event: 'push', conclusion: 'success' })));
  assert.equal(perDay(30, 12), 60);
  assert.equal(overBudget(s, { 'a.yml': { budget: 40 } }, { windowHours: 12 }).length, 0);
  const over = overBudget(s, { 'a.yml': { budget: 20 } }, { windowHours: 12 });
  assert.equal(over[0].runsPerDay, 60);
  assert.equal(over[0].ratio, 3);
  assert.equal(overBudget(s, { 'a.yml': { budget: null, exempt: 'x' } }, { windowHours: 12 }).length, 0);
});

test('missingBudget skips legacy files and honours either header', () => {
  const files = { 'old.yml': 'x', 'new-ok.yml': '# runs-budget: 5/day', 'new-ex.yml': '# runs-budget-ok: manual', 'new-bad.yml': 'name: n' };
  assert.deepEqual(missingBudget(files, ['old.yml']), ['new-bad.yml']);
});

test('header is read only before jobs:, and budget must be positive', () => {
  assert.equal(parseRunsBudget('name: x\njobs:\n  a:\n    steps:\n      - run: |\n          # runs-budget: 5/day').budget, null);
  assert.equal(parseRunsBudget('# runs-budget: 0/day\njobs:').budget, null);
  assert.equal(parseRunsBudget('name: x\n# runs-budget: 5/day\njobs:').budget, 5);
});

test('fetchSlice splits a saturated slice and rejects malformed responses', async () => {
  const require = createRequire(import.meta.url);
  const { fetchSlice } = require(path.join(ROOT, 'scripts', 'audit-actions-volume.js'));
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ id: i }));
  let calls = 0;
  // whole window returns full pages (saturated); halves return 5 runs each
  const fetchJson = async (url) => {
    calls++;
    const [a, b] = url.match(/created=([^&]+)/)[1].split('..').map(Date.parse);
    return { workflow_runs: b - a > 3000 * 1000 ? mk(100) : mk(5) };
  };
  const runs = await fetchSlice(Date.parse('2026-12-03T22:00:00Z'), Date.parse('2026-12-04T00:00:00Z'), fetchJson);
  assert.ok(runs.length > 0 && calls > 10);
  await assert.rejects(() => fetchSlice(0, 60000, async () => null), /unexpected API response/);
});

// Advisory first (CLAUDE.md rule 19): a missing header prints a diagnostic and
// only fails the test once ACTIONS_BUDGET_STRICT=1 arms it.
test('class guard: workflows outside the legacy list should declare a runs-budget', (t) => {
  const legacy = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'actions-budget-legacy.json'), 'utf8')).files;
  const files = {};
  for (const f of fs.readdirSync(WF_DIR)) if (/\.ya?ml$/.test(f)) files[f] = fs.readFileSync(path.join(WF_DIR, f), 'utf8');
  const missing = missingBudget(files, legacy);
  if (missing.length) t.diagnostic(`ADVISORY: workflows without a runs-budget header: ${missing.join(', ')}`);
  if (process.env.ACTIONS_BUDGET_STRICT === '1') assert.deepEqual(missing, [], 'new workflow needs `# runs-budget: N/day` or `# runs-budget-ok: <reason>`');
});
