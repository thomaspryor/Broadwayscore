// A plain manual run once had no size limit: it tried 4,707 shows, was killed at the
// 90-minute job limit and lost its LLM usage rows. Runs the real workflow step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const yaml = createRequire(import.meta.url)('js-yaml');
const read = p => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const job = yaml.load(read('.github/workflows/generate-related-shows.yml')).jobs.generate;
const step = job.steps.find(s => s.name === 'Generate related shows');

function argsFor({ force = '', show = '' }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'related-cap-'));
  try {
    const stub = path.join(dir, 'node');
    writeFileSync(stub, '#!/bin/bash\necho "$@"\n');
    chmodSync(stub, 0o755);
    return execFileSync('bash', ['-eo', 'pipefail', '-c', step.run], {
      env: { PATH: `${dir}:${process.env.PATH}`, INPUT_FORCE: force, INPUT_SHOW_FILTER: show },
      encoding: 'utf8',
    }).trim().split(/\s+/).slice(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('scheduled and plain manual runs are capped; only force and a named show are not', () => {
  assert.equal(step.env.INPUT_FORCE, '${{ inputs.force }}');
  assert.ok(argsFor({}).includes('--max=200'), 'schedule: inputs are empty');
  assert.ok(argsFor({ force: 'false' }).includes('--max=200'), 'plain manual run');
  assert.deepEqual(argsFor({ force: 'true' }).slice(1), ['--force']);
  assert.deepEqual(argsFor({ force: 'false', show: 'hamilton' }).slice(1), ['--show=hamilton']);
});

test('every run stops itself at least 10 minutes before the job limit', () => {
  for (const c of [{}, { force: 'true' }, { show: 'hamilton' }]) {
    const min = Number(argsFor(c)[0].replace('--time-budget-min=', ''));
    assert.ok(min > 0 && min <= job['timeout-minutes'] - 10, `budget ${min}`);
  }
  assert.match(read('scripts/generate-related-shows.js'), /budget = createRunBudget\(parseTimeBudgetMin\(args\)\)/);
  assert.match(read('scripts/generate-related-shows.js'), /if \(budget\.exceeded\(\)\)[\s\S]{0,250}break;/);
});

test('a second force run on the same day carries on instead of starting over', () => {
  const { needsRefresh } = createRequire(import.meta.url)('../../scripts/lib/related-shows-eligibility.js');
  const today = '2026-12-31';
  const done = { lastUpdated: today };
  const recent = { lastUpdated: '2026-12-20' };
  assert.equal(needsRefresh(done, { force: true, today }), false);
  assert.equal(needsRefresh(recent, { force: true, today }), true);
  assert.equal(needsRefresh(done, { force: true, named: true, today }), true, 'a named show is always redone');
  assert.equal(needsRefresh(recent, { today }), false);
  assert.equal(needsRefresh({ lastUpdated: '2026-11-30' }, { today }), true);
  assert.equal(needsRefresh({ lastUpdated: '2026-11-01' }, { today: '2026-12-01' }), true, 'monthly run after a 30-day month');
  assert.equal(needsRefresh(undefined, { today }), true);
  assert.equal(needsRefresh({ ...done, fallback: true }, { force: true, today }), true, 'the model never ranked it');
  assert.equal(needsRefresh({ ...done, fallback: true }, { today }), true);
  const script = read('scripts/generate-related-shows.js');
  assert.match(script, /showsToProcess = eligibleShows\.filter\(s =>\s+needsRefresh\(existingData\.shows\[s\.id\], \{ force, named: Boolean\(showFilter\), today \}\)\)/);
  assert.match(script, /if \(recs\.length === 0 && candidates\.length > 0\) fallbackIds\.add\(show\.id\);/);
  assert.match(script, /else delete existingData\.shows\[show\.id\]\.fallback;/);
  assert.match(script, /if \(fallbackIds\.has\(show\.id\)\) existingData\.shows\[show\.id\]\.fallback = true;/);
});
